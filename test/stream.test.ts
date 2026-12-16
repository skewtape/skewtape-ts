/** sk.stream against a scripted feed server (the ws package): each
 * connection runs one step of the script, the server's messages as
 * docs/public/feed.md gives them. The Python suite runs the same cases. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { inspect } from "node:util";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type WebSocket as ServerSocket } from "ws";

import { AuthenticationError, ConfigurationError, ForbiddenPlanError, InvalidRequestError, Skewtape, SkewtapeError, Stream, feedUrl, type FeedMessage } from "../src/index.js";
import { MAX_BUFFERED } from "../src/stream.js";

type Step = (ws: ServerSocket, feed: Feed) => Promise<void>;

class Feed {
  connections = 0;
  received: Record<string, unknown>[][] = [];
  private readonly server: WebSocketServer;
  private readonly inbox: Map<ServerSocket, { queue: string[]; wake?: () => void }> = new Map();

  readonly ready: Promise<void>;

  constructor(readonly script: Step[]) {
    this.server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    this.ready = new Promise((r) => this.server.once("listening", () => r()));
    this.server.on("connection", (ws) => {
      const i = this.connections++;
      this.received.push([]);
      const box: { queue: string[]; wake?: () => void } = { queue: [] };
      this.inbox.set(ws, box);
      ws.on("message", (data) => {
        box.queue.push(data.toString());
        box.wake?.();
      });
      void this.script[Math.min(i, this.script.length - 1)]!(ws, this).catch(() => undefined);
    });
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1/feed`;
  }

  async recv(ws: ServerSocket): Promise<Record<string, unknown>> {
    const box = this.inbox.get(ws)!;
    while (box.queue.length === 0) await new Promise<void>((r) => (box.wake = r));
    const msg = JSON.parse(box.queue.shift()!) as Record<string, unknown>;
    this.received[this.received.length - 1]!.push(msg);
    return msg;
  }

  stop(): Promise<void> {
    for (const c of this.server.clients) c.terminate();
    return new Promise((r) => this.server.close(() => r()));
  }
}

const feeds: Feed[] = [];
after(async () => {
  for (const f of feeds) await f.stop();
});

async function startFeed(script: Step[]): Promise<Feed> {
  const f = new Feed(script);
  feeds.push(f);
  await f.ready;
  return f;
}

function hello(ws: ServerSocket): void {
  ws.send(JSON.stringify({ op: "hello", connection_id: "c", plan: "builder", seq: 0 }));
}

function event(seq: number, kind: string, payload: Record<string, unknown>, venue = "limitless", topic = "trades"): string {
  return JSON.stringify({ op: "event", seq, topic, kind, venue, market_id: "m1", at: "2026-11-15T12:00:00Z", payload });
}

function fill(tx: string, index: number): Record<string, unknown> {
  return { venue: "limitless", market_id: "m1", tx_hash: tx, log_index: index, price: 0.5 };
}

function streamOn(feed: Feed, sleeps: number[], extra: Partial<ConstructorParameters<typeof Stream>[2]> = {}): Stream {
  return new Stream(feed.url, "st_live_test", { topics: ["trades"], WebSocket, ...extra }, async (s) => void sleeps.push(s), () => 1);
}

async function drain(stream: Stream, got: FeedMessage[]): Promise<unknown> {
  try {
    for await (const msg of stream) got.push(msg);
    return undefined;
  } catch (err) {
    return err;
  }
}

test("sk.stream dedupes trades and resumes after a reconnect", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      assert.deepEqual(await f.recv(ws), { op: "auth", key: "st_live_test" }, "the key is the first message");
      hello(ws);
      await f.recv(ws);
      ws.send(JSON.stringify({ op: "subscribed", topics: ["trades"] }));
      ws.send(event(10, "trade", fill("0xA", 1)));
      ws.send(event(11, "trade", fill("0xa", 1)));
      ws.send(event(12, "trades_batch", { venue: "limitless", count: 2, fills: [fill("0xA", 1), fill("0xB", 2)] }));
      ws.send(event(13, "trade_withdrawn", { venue: "limitless", market_id: "m1", tx_hash: "0xB", log_index: 2, reason: "reorg" }));
      ws.send(event(14, "trade", fill("0xB", 2)));
      ws.close(4000, "the connection reached its age limit");
    },
    async (ws, f) => {
      await f.recv(ws);
      hello(ws);
      await f.recv(ws);
      ws.send(JSON.stringify({ op: "subscribed", topics: ["trades"] }));
      ws.send(event(14, "trade", fill("0xB", 2)));
      ws.send(event(15, "market_new", { venue: "limitless", market_id: "m2" }, "limitless", "markets"));
      ws.close(4001, "the API key was revoked");
    },
  ]);
  const sleeps: number[] = [];
  const got: FeedMessage[] = [];
  const err = await drain(streamOn(feed, sleeps), got);
  assert.ok(err instanceof AuthenticationError, String(err));
  assert.match((err as Error).message, /4001/);
  assert.deepEqual(got.map((m) => m.seq), [10, 12, 13, 14, 15], "the duplicate and the replayed seq are dropped");
  const batch = got[1]!.payload as { fills: { tx_hash: string }[]; count: number };
  assert.deepEqual(batch.fills.map((f) => f.tx_hash), ["0xB"], "the batch keeps the fill not yet yielded");
  assert.equal(batch.count, 1);
  assert.equal(got[2]!.kind, "trade_withdrawn");
  assert.deepEqual(feed.received[0]![1], { op: "subscribe", topics: ["trades"] });
  assert.deepEqual(feed.received[1]![1], { op: "subscribe", topics: ["trades"], resume_from: 14 }, "resumes from the last seq yielded");
  assert.deepEqual(sleeps, [1], "one wait before the reconnect");
});

test("a reconnect notice reconnects at once", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      await f.recv(ws);
      hello(ws);
      await f.recv(ws);
      ws.send(JSON.stringify({ op: "subscribed", topics: ["trades"] })); // the notice's seq is trusted once subscribed
      ws.send(event(5, "trade", fill("0xC", 0)));
      ws.send(JSON.stringify({ op: "reconnect", in_seconds: 240, resume_from: 7 }));
    },
    async (ws, f) => {
      await f.recv(ws);
      hello(ws);
      await f.recv(ws);
      ws.send(event(8, "trade", fill("0xD", 0)));
      ws.close(4003, "the account moved to the free plan");
    },
  ]);
  const sleeps: number[] = [];
  const got: FeedMessage[] = [];
  const err = await drain(streamOn(feed, sleeps, { markets: [{ venue: "limitless", market_id: "m1" }], resumeFrom: 3 }), got);
  assert.ok(err instanceof ForbiddenPlanError, String(err));
  assert.deepEqual(got.map((m) => m.seq), [5, 8]);
  assert.equal(feed.received[0]![1]!.resume_from, 3, "the resumeFrom it was given");
  assert.deepEqual(feed.received[0]![1]!.markets, [{ venue: "limitless", market_id: "m1" }]);
  assert.equal(feed.received[1]![1]!.resume_from, 7, "the notice's resume_from");
  assert.deepEqual(sleeps, [], "a reconnect notice waits for nothing");
});

test("errors that end the stream and errors that do not", async () => {
  const refuse = await startFeed([
    async (ws, f) => {
      await f.recv(ws);
      hello(ws);
      await f.recv(ws);
      ws.send(JSON.stringify({ op: "error", code: "topic_not_in_plan", message: "The event_spread topic needs the pro plan.", upgrade_url: "https://www.skewtape.com/#pricing" }));
    },
  ]);
  const err = await drain(streamOn(refuse, []), []);
  assert.ok(err instanceof ForbiddenPlanError, String(err));
  assert.equal((err as ForbiddenPlanError).code, "topic_not_in_plan");
  assert.equal((err as ForbiddenPlanError).upgradeUrl, "https://www.skewtape.com/#pricing");

  const notReady = await startFeed([
    async (ws, f) => {
      await f.recv(ws);
      hello(ws);
      await f.recv(ws);
      ws.send(JSON.stringify({ op: "error", code: "not_ready", message: "the server is still starting" }));
      await f.recv(ws);
      ws.send(JSON.stringify({ op: "subscribed", topics: ["trades"] }));
      ws.send(JSON.stringify({ op: "error", code: "superseded", message: "subscribe replaced" }));
      ws.send(JSON.stringify({ op: "error", code: "topic_not_in_plan", message: "event_spread stops: your plan changed" }));
      ws.send(event(3, "trade", fill("0xE", 0)));
      ws.close(4003, "the account moved to the free plan");
    },
  ]);
  const sleeps: number[] = [];
  const got: FeedMessage[] = [];
  const err2 = await drain(streamOn(notReady, sleeps), got);
  assert.ok(err2 instanceof ForbiddenPlanError, String(err2));
  assert.deepEqual(got.map((m) => m.op), ["error", "error", "event"], "superseded and a topic taken away mid-connection are told, not thrown");
  assert.equal(notReady.received[0]!.length, 3, "auth, then subscribed again after not_ready");
  assert.deepEqual(sleeps, [1]);
});

test("a key the feed could not check backs off", async () => {
  // The feed sends an internal error and closes 1011 before its hello when
  // it could not reach its database to check the key: no verdict on the key,
  // so the stream reconnects, after the failure backoff, growing while it
  // lasts. A bare 1011 (the error lost, a proxy) backs off the same.
  const unchecked: Step = async (ws, f) => {
    await f.recv(ws);
    ws.send(JSON.stringify({ op: "error", code: "internal", message: "the feed could not check the API key; reconnect in a few seconds" }));
    ws.close(1011, "internal");
  };
  const bare: Step = async (ws, f) => {
    await f.recv(ws);
    ws.close(1011, "internal");
  };
  const feed = await startFeed([
    unchecked,
    unchecked,
    bare,
    async (ws, f) => {
      await f.recv(ws);
      hello(ws);
      await f.recv(ws);
      ws.close(4001, "revoked");
    },
  ]);
  const sleeps: number[] = [];
  const got: FeedMessage[] = [];
  const err = await drain(streamOn(feed, sleeps), got);
  assert.ok(err instanceof AuthenticationError, String(err));
  assert.deepEqual(sleeps, [1, 2, 4]);
  assert.equal(feed.connections, 4);
  assert.ok(
    got.every((m) => m.op === "error" && (m as { code?: string }).code === "internal"),
    "the error is told, nothing else",
  );
});

test("failed connections back off up to maxReconnects", async () => {
  const sleeps: number[] = [];
  const stream = new Stream("ws://127.0.0.1:9/v1/feed", "k", { topics: ["trades"], WebSocket, maxReconnects: 3 }, async (s) => void sleeps.push(s), () => 0);
  const err = await drain(stream, []);
  assert.ok(err instanceof SkewtapeError, String(err));
  assert.match((err as Error).message, /did not answer after 4 tries/);
  assert.deepEqual(sleeps, [0.5, 1, 2], "doubling from 1 s, with the jitter taking up to half off");
});

test("close ends the iteration", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      await f.recv(ws);
      hello(ws);
      await f.recv(ws);
      for (let seq = 1; seq < 1000 && ws.readyState === ws.OPEN; seq++) ws.send(event(seq, "trade", fill(`0x${seq.toString(16)}`, 0)));
    },
  ]);
  const stream = streamOn(feed, []);
  let seen = 0;
  for await (const _ of stream) {
    seen++;
    if (seen === 3) stream.close();
  }
  assert.equal(seen, 3, "nothing is yielded after close(), the frames already read included");
  assert.equal(stream.lastSeq, 3);
  assert.equal(feed.connections, 1, "no reconnect after close");
});

test("sk.stream builds the feed URL and needs a WebSocket", () => {
  const sk = new Skewtape({ apiKey: "st_live_key", baseUrl: "https://api.example.test/" });
  const s = sk.stream({ topics: ["trades", "markets"], venues: ["kalshi"], WebSocket });
  assert.equal(s.url, "wss://api.example.test/v1/feed");
  assert.equal(feedUrl("http://localhost:8080"), "ws://localhost:8080/v1/feed");
  assert.throws(() => feedUrl("ftp://x"), ConfigurationError);
  assert.throws(() => sk.stream({ topics: [], WebSocket }), ConfigurationError);
  const saved = (globalThis as { WebSocket?: unknown }).WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
  try {
    assert.throws(() => sk.stream({ topics: ["trades"] }), /no WebSocket/);
  } finally {
    (globalThis as { WebSocket?: unknown }).WebSocket = saved;
  }
});

function helloAt(ws: ServerSocket, seq: number, extra: Record<string, unknown> = {}): void {
  ws.send(JSON.stringify({ op: "hello", connection_id: "c", plan: "builder", seq, ...extra }));
}

function subscribed(ws: ServerSocket): void {
  ws.send(JSON.stringify({ op: "subscribed", topics: ["trades"] }));
}

/** Auth, hello at seq, the subscribe read: a connection's start. */
async function start(ws: ServerSocket, f: Feed, seq = 0, extra: Record<string, unknown> = {}): Promise<void> {
  await f.recv(ws);
  helloAt(ws, seq, extra);
  await f.recv(ws);
}

test("a stream with no event yet resumes from hello or the close reason (B1)", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      await start(ws, f, 100);
      subscribed(ws);
      ws.close(1001, "server restarting; resume_from=104");
    },
    async (ws, f) => {
      await start(ws, f, 120);
      subscribed(ws);
      ws.close(1011, "internal error");
    },
    async (ws, f) => {
      await start(ws, f, 130);
      subscribed(ws);
      ws.send(event(131, "trade", fill("0xF", 0)));
      ws.close(4009, "slow consumer; resume_from=133");
    },
    async (ws, f) => {
      await start(ws, f, 140);
      ws.close(4001, "the API key was revoked");
    },
  ]);
  const got: FeedMessage[] = [];
  const err = await drain(streamOn(feed, []), got);
  assert.ok(err instanceof AuthenticationError, String(err));
  assert.deepEqual(got.map((m) => m.seq), [131]);
  assert.equal(feed.received[0]![1]!.resume_from, undefined, "the first connection subscribes from now");
  assert.equal(feed.received[1]![1]!.resume_from, 104, "the 1001 reason's seq, past the first hello's 100");
  assert.equal(feed.received[2]![1]!.resume_from, 104, "a close with no seq keeps the floor, not the new hello's 120");
  assert.equal(feed.received[3]![1]!.resume_from, 133, "the 4009 reason's seq, past the last event");
});

test("a quiet stream resumes from the first hello, and a resync moves past its head", async () => {
  const quiet = await startFeed([
    async (ws, f) => {
      await start(ws, f, 100);
      subscribed(ws);
      ws.close(1011, "internal error");
    },
    async (ws, f) => {
      await start(ws, f, 150);
      ws.close(4001, "revoked");
    },
  ]);
  await drain(streamOn(quiet, []), []);
  assert.equal(quiet.received[1]![1]!.resume_from, 100);

  const resync = await startFeed([
    async (ws, f) => {
      await start(ws, f, 9000);
      ws.send(JSON.stringify({ op: "resync", floor: 5000, head: 9000 }));
      subscribed(ws);
      ws.close(1001, "server restarting");
    },
    async (ws, f) => {
      await start(ws, f, 9100);
      ws.close(4001, "revoked");
    },
  ]);
  await drain(streamOn(resync, [], { resumeFrom: 10 }), []);
  assert.equal(resync.received[0]![1]!.resume_from, 10);
  assert.equal(resync.received[1]![1]!.resume_from, 9000, "past the resync's head, not the old seq again");
});

test("1009 throws", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      await start(ws, f);
      ws.close(1009, "message too big");
    },
  ]);
  const err = await drain(streamOn(feed, []), []);
  assert.ok(err instanceof InvalidRequestError, String(err));
  assert.match((err as Error).message, /1009/);
  assert.equal(feed.connections, 1);
});

test("a connection that worked resets the backoff (S2)", async () => {
  const quiet: Step = async (ws, f) => {
    await start(ws, f);
    subscribed(ws);
    ws.close(1001, "server restarting");
  };
  const feed = await startFeed([
    quiet,
    quiet,
    quiet,
    quiet,
    async (ws, f) => {
      await start(ws, f);
      ws.close(4001, "revoked");
    },
  ]);
  const sleeps: number[] = [];
  const err = await drain(streamOn(feed, sleeps, { maxReconnects: 1 }), []);
  assert.ok(err instanceof AuthenticationError, String(err));
  assert.deepEqual(sleeps, [1, 1, 1, 1]);
});

test("the connection limit on a reconnect is tried again for two minutes (S3)", async () => {
  const worked: Step = async (ws, f) => {
    await start(ws, f);
    subscribed(ws);
    ws.close(1001, "server restarting");
  };
  const limited: Step = async (ws, f) => {
    await start(ws, f);
    ws.send(JSON.stringify({ op: "error", code: "connection_limit", message: "connection limit reached: 3 of 3 in use" }));
    ws.close(4008, "connection limit reached: 3 of 3 in use");
  };
  const feed = await startFeed([
    worked,
    limited,
    limited,
    async (ws, f) => {
      await start(ws, f);
      subscribed(ws);
      ws.send(event(1, "trade", fill("0x1", 0)));
      ws.close(4001, "revoked");
    },
  ]);
  const got: FeedMessage[] = [];
  const at = (now: () => number) => new Stream(feed.url, "k", { topics: ["trades"], WebSocket }, async () => undefined, () => 1, now);
  const err = await drain(at(() => 0), got);
  assert.ok(err instanceof AuthenticationError, String(err));
  assert.deepEqual(got.map((m) => m.seq), [1]);
  assert.equal(feed.connections, 4);

  const first = await startFeed([limited]);
  const err2 = await drain(streamOn(first, []), []);
  assert.ok(err2 instanceof ForbiddenPlanError, String(err2));
  assert.equal(first.connections, 1, "the first connection's limit throws at once");

  const late = await startFeed([worked, limited]);
  let t = 0;
  const err3 = await drain(new Stream(late.url, "k", { topics: ["trades"], WebSocket }, async () => undefined, () => 1, () => (t += 61_000)), []);
  assert.ok(err3 instanceof ForbiddenPlanError, String(err3));
  assert.equal(late.connections, 4, "tried again within the two minutes, then thrown");
});

test("a connection silent for two heartbeats reconnects, and pings go out (S4)", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      await start(ws, f, 0, { heartbeat_seconds: 0.05 });
      subscribed(ws);
      // Silent from here, and no close: a half-open socket. The close at
      // the end only bounds the test when the heartbeat does not work.
      await new Promise((r) => setTimeout(r, 1000));
      if (ws.readyState === ws.OPEN) ws.close(1001, "server restarting");
    },
    async (ws, f) => {
      await start(ws, f);
      ws.close(4001, "revoked");
    },
  ]);
  const sleeps: number[] = [];
  const started = Date.now();
  const err = await drain(streamOn(feed, sleeps), []);
  assert.ok(err instanceof AuthenticationError, String(err));
  assert.ok(Date.now() - started < 900, "reconnected after about two heartbeats, not when the server gave up");
  assert.equal(feed.connections, 2);
  assert.deepEqual(sleeps, [1]);
});

test("a loop that falls behind reconnects from its last seq, its buffer bounded (S5)", async () => {
  let sent!: () => void;
  const allSent = new Promise<void>((r) => (sent = r));
  const total = MAX_BUFFERED + 50;
  const feed = await startFeed([
    async (ws, f) => {
      await start(ws, f);
      subscribed(ws);
      for (let seq = 1; seq <= total; seq++) ws.send(event(seq, "market_new", { venue: "limitless", market_id: `m${seq}` }, "limitless", "markets"));
      await new Promise<void>((r) => ws.send("", () => r()));
      setTimeout(sent, 200);
    },
    async (ws, f) => {
      await start(ws, f);
      ws.close(4001, "revoked");
    },
  ]);
  const stream = streamOn(feed, []);
  let count = 0;
  let last = 0;
  const err = await (async () => {
    try {
      for await (const msg of stream) {
        if (count === 0) await allSent; // the loop is busy while the server sends
        count++;
        last = msg.seq as number;
      }
    } catch (e) {
      return e;
    }
    return undefined;
  })();
  assert.ok(err instanceof AuthenticationError, String(err));
  assert.ok(count <= MAX_BUFFERED + 1, `at most the buffer and the message in hand: ${count}`);
  assert.equal(last, count, "in order, none skipped");
  assert.equal(feed.received[1]![1]!.resume_from, last, "the reconnect resumes from the last seq yielded");
});

test("a topic the plan took away is left out of the next subscription (N3)", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      await start(ws, f);
      subscribed(ws);
      ws.send(
        JSON.stringify({
          op: "error",
          code: "topic_not_in_plan",
          message: "topic event_spread needs the Pro plan or above; this key is on Builder; the subscription keeps its other topics",
        }),
      );
      ws.close(1001, "server restarting");
    },
    async (ws, f) => {
      await start(ws, f);
      ws.close(4001, "revoked");
    },
  ]);
  const got: FeedMessage[] = [];
  await drain(streamOn(feed, [], { topics: ["trades", "event_spread"] }), got);
  assert.equal(got[0]!.code, "topic_not_in_plan");
  assert.deepEqual(feed.received[0]![1]!.topics, ["trades", "event_spread"]);
  assert.deepEqual(feed.received[1]![1]!.topics, ["trades"]);
});

test("close() ends a wait at once (N4)", async () => {
  const stream = new Stream("ws://127.0.0.1:9/v1/feed", "k", { topics: ["trades"], WebSocket }, undefined, () => 1);
  const started = Date.now();
  const done = drain(stream, []);
  await new Promise((r) => setTimeout(r, 150));
  stream.close();
  assert.equal(await done, undefined);
  assert.ok(Date.now() - started < 900, "close() ended the 1 s wait");
});

test("inspecting or logging the client or a stream does not show the key (B2)", () => {
  const sk = new Skewtape({ apiKey: "st_live_secret_key", baseUrl: "https://api.example.test" });
  const stream = sk.stream({ topics: ["trades"], WebSocket });
  for (const shown of [inspect(sk, { depth: 5, showHidden: true }), inspect(stream, { depth: 5, showHidden: true }), JSON.stringify(stream), String(Object.values(sk))]) {
    assert.ok(!shown.includes("st_live_secret_key"), shown);
  }
});

function refuseReplays(ws: ServerSocket, wait = 300): void {
  ws.send(
    JSON.stringify({
      op: "error",
      code: "replay_limited",
      message: `too many replays for this account, across its keys: 6 a minute and 36 an hour on its plan. Resume less often; subscribe without resume_from to go on from now, or with it again in ${wait} seconds`,
    }),
  );
}

test("a seq from a connection whose subscription never ran is not trusted (round 2 B1)", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      await start(ws, f, 100);
      subscribed(ws);
      ws.send(event(101, "trade", fill("0x65", 0)));
      ws.close(1001, "server restarting; resume_from=101");
    },
    async (ws, f) => {
      await start(ws, f, 200);
      refuseReplays(ws);
      ws.close(1001, "server restarting; resume_from=200");
    },
    async (ws, f) => {
      await start(ws, f, 250);
      refuseReplays(ws);
      ws.send(JSON.stringify({ op: "reconnect", in_seconds: 240, resume_from: 250 }));
    },
    async (ws, f) => {
      await start(ws, f, 300);
      ws.close(4001, "revoked");
    },
  ]);
  const sleeps: number[] = [];
  const got: FeedMessage[] = [];
  const stream = streamOn(feed, sleeps);
  const err = await drain(stream, got);
  assert.ok(err instanceof AuthenticationError, String(err));
  assert.deepEqual(got.map((m) => m.seq ?? m.code), [101, "replay_limited", "replay_limited"], "each refusal is told");
  assert.equal(feed.received[1]![1]!.resume_from, 101);
  assert.equal(feed.received[2]![1]!.resume_from, 101, "not the refused connection's 200");
  assert.equal(feed.received[3]![1]!.resume_from, 101, "not the notice's 250 on a connection never subscribed");
  assert.equal(stream.resumeFrom, 101);
  assert.ok(sleeps.includes(300), "the wait the refusal names");
});

test("replay_limited refusals in a row count toward maxReconnects (round 2 S1)", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      await start(ws, f);
      refuseReplays(ws, 5);
      await f.recv(ws);
      refuseReplays(ws, 5);
      // A stream that waited a third time would subscribe again, and end here.
      await f.recv(ws);
      ws.close(4001, "revoked");
    },
  ]);
  const sleeps: number[] = [];
  const got: FeedMessage[] = [];
  const err = await drain(streamOn(feed, sleeps, { resumeFrom: 10, maxReconnects: 1 }), got);
  assert.ok(err instanceof SkewtapeError, String(err));
  assert.match((err as Error).message, /refused 2 replays in a row/);
  assert.deepEqual(got.map((m) => m.code), ["replay_limited", "replay_limited"]);
  assert.deepEqual(sleeps, [5]);
});

test("resumeFrom is the point to keep (round 2 N1)", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      await start(ws, f, 40);
      subscribed(ws);
      ws.send(JSON.stringify({ op: "snapshot", event_id: "e" }));
      ws.send(event(41, "trade", fill("0x29", 0)));
      ws.send(JSON.stringify({ op: "resync", floor: 60, head: 90 }));
      ws.close(4001, "revoked");
    },
  ]);
  const stream = streamOn(feed, []);
  const seen: [number | undefined, number | undefined][] = [];
  try {
    for await (const _ of stream) seen.push([stream.lastSeq, stream.resumeFrom]);
  } catch {
    // the 4001 ends it
  }
  assert.deepEqual(seen, [
    [undefined, 40],
    [41, 41],
    [41, 90],
  ]);
});

test("not_ready backs off (round 2 N3)", async () => {
  const feed = await startFeed([
    async (ws, f) => {
      await f.recv(ws);
      hello(ws);
      for (let i = 0; i < 3; i++) {
        await f.recv(ws);
        ws.send(JSON.stringify({ op: "error", code: "not_ready", message: "the server is still starting" }));
      }
      await f.recv(ws);
      ws.close(4001, "revoked");
    },
  ]);
  const sleeps: number[] = [];
  const err = await drain(streamOn(feed, sleeps), []);
  assert.ok(err instanceof AuthenticationError, String(err));
  assert.deepEqual(sleeps, [1, 2, 4]);
});

test("unknown_plan or unknown_topic on a first subscribe ends the stream (round 2 N4)", async () => {
  for (const [code, cls] of [
    ["unknown_topic", InvalidRequestError],
    ["unknown_plan", ForbiddenPlanError],
  ] as const) {
    const feed = await startFeed([
      async (ws, f) => {
        await start(ws, f);
        ws.send(JSON.stringify({ op: "error", code, message: "not known" }));
        // A stream that read on would end here, on another error.
        setTimeout(() => ws.readyState === ws.OPEN && ws.close(4001, "revoked"), 300);
      },
    ]);
    const err = await drain(streamOn(feed, []), []);
    assert.ok(err instanceof cls, `${code}: ${String(err)}`);
    assert.equal(feed.connections, 1);
  }
});

test("close() leaves no timer of a wait pending (round 2 N2)", async () => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const stream = new Stream("ws://127.0.0.1:9/v1/feed", "k", { topics: ["trades"], WebSocket }, undefined, () => 1);
  const done = drain(stream, []);
  await new Promise((r) => setTimeout(r, 150)); // in the first backoff, 1 s
  const waiting = timers();
  stream.close();
  await new Promise((r) => setImmediate(r));
  assert.ok(timers() < waiting, `the wait's timer is cleared at close(): ${timers()} after, ${waiting} before`);
  assert.equal(await done, undefined);
});
