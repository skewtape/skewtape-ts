import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ChecksumError, ForbiddenPlanError, NotFoundError, Skewtape, SkewtapeError, downloadFile, verifyChecksums } from "../src/index.js";
import { MockAPI, sha256 } from "./mock.js";

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** A temporary folder for one test, removed afterwards. */
async function inTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "skewtape-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("download verifies the sha256 and resumes a partial file", () =>
  inTempDir(async (dir) => {
    const api = new MockAPI();
    const content = new Uint8Array(256 * 40).map((_, i) => i % 256);
    api.files["/files/fills.parquet"] = content;
    const dest = join(dir, "fills.parquet");
    await writeFile(`${dest}.part`, content.slice(0, 3000));
    const got = await downloadFile("https://files.example/files/fills.parquet", dest, { sha256: sha256(content), fetch: api.fetch });
    assert.equal(got, dest);
    assert.deepEqual(new Uint8Array(await readFile(dest)), content);
    assert.equal(await exists(`${dest}.part`), false);
    assert.equal(api.requests.at(-1)!.headers.get("range"), "bytes=3000-");
    const before = api.requests.length;
    await downloadFile("https://files.example/files/fills.parquet", dest, { sha256: sha256(content), fetch: api.fetch });
    assert.equal(api.requests.length, before, "already there with the right digest: no request");
  }));

test("download rejects a bad checksum and keeps nothing", () =>
  inTempDir(async (dir) => {
    const api = new MockAPI();
    api.files["/files/x.bin"] = new TextEncoder().encode("hello");
    const dest = join(dir, "x.bin");
    await assert.rejects(downloadFile("https://files.example/files/x.bin", dest, { sha256: "00".repeat(32), fetch: api.fetch }), (err: unknown) => {
      assert.ok(err instanceof ChecksumError);
      assert.equal(err.actual, sha256("hello"));
      return true;
    });
    assert.equal(await exists(dest), false);
    assert.equal(await exists(`${dest}.part`), false);
  }));

test("a complete .part is accepted when the host answers 416 to the range", () =>
  inTempDir(async (dir) => {
    const api = new MockAPI();
    const content = new Uint8Array(256 * 20).map((_, i) => i % 256);
    api.files["/files/a.bin"] = content;
    const dest = join(dir, "a.bin");
    // A crash after the last write: the .part is whole.
    await writeFile(`${dest}.part`, content);
    const got = await downloadFile("https://files.example/files/a.bin", dest, { sha256: sha256(content), fetch: api.fetch });
    assert.equal(got, dest);
    assert.deepEqual(new Uint8Array(await readFile(dest)), content);
    assert.equal(await exists(`${dest}.part`), false);
    assert.equal(api.requests.at(-1)!.headers.get("range"), `bytes=${content.length}-`);
    // Without a digest the whole .part is taken as is.
    api.files["/files/c.bin"] = content;
    await writeFile(join(dir, "c.bin.part"), content);
    await downloadFile("https://files.example/files/c.bin", join(dir, "c.bin"), { fetch: api.fetch });
    assert.deepEqual(new Uint8Array(await readFile(join(dir, "c.bin"))), content);
    // A whole .part with the wrong bytes fails the check and is removed.
    api.files["/files/b.bin"] = new TextEncoder().encode("right");
    await writeFile(join(dir, "b.bin.part"), "wrong");
    await assert.rejects(downloadFile("https://files.example/files/b.bin", join(dir, "b.bin"), { sha256: sha256("right"), fetch: api.fetch }), ChecksumError);
    assert.equal(await exists(join(dir, "b.bin.part")), false);
    assert.equal(await exists(join(dir, "b.bin")), false);
  }));

test("verifyChecksums reads CHECKSUMS.sha256", () =>
  inTempDir(async (dir) => {
    await writeFile(join(dir, "markets.parquet"), "m");
    await writeFile(join(dir, "manifest.json"), "{}");
    await writeFile(join(dir, "CHECKSUMS.sha256"), `${sha256("m")}  markets.parquet\n${sha256("{}")}  manifest.json\n`);
    const checked = await verifyChecksums(dir);
    assert.deepEqual(checked.map((p) => p.slice(dir.length + 1)), ["markets.parquet", "manifest.json"]);
    await writeFile(join(dir, "markets.parquet"), "changed");
    await assert.rejects(verifyChecksums(dir), (err: unknown) => err instanceof ChecksumError && err.path.endsWith("markets.parquet"));
    await writeFile(join(dir, "CHECKSUMS.sha256"), `${sha256("x")}  missing.parquet\n`);
    await assert.rejects(verifyChecksums(dir), (err: unknown) => err instanceof SkewtapeError && /missing/.test(err.message));
  }));

test("verifyChecksums refuses a path that leaves the folder", () =>
  inTempDir(async (dir) => {
    await writeFile(join(dir, "CHECKSUMS.sha256"), `${sha256("x")}  ../outside.parquet\n`);
    await assert.rejects(verifyChecksums(dir), (err: unknown) => err instanceof SkewtapeError && /outside the folder/.test(err.message));
    await writeFile(join(dir, "CHECKSUMS.sha256"), `${sha256("x")}  /etc/hosts\n`);
    await assert.rejects(verifyChecksums(dir), (err: unknown) => err instanceof SkewtapeError && /outside the folder/.test(err.message));
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "a.parquet"), "x");
    await writeFile(join(dir, "CHECKSUMS.sha256"), `${sha256("x")}  sub/a.parquet\n`);
    assert.deepEqual((await verifyChecksums(dir)).map((p) => p.slice(dir.length + 1)), [join("sub", "a.parquet")]);
  }));

test("a .part longer than the file starts over", () =>
  inTempDir(async (dir) => {
    // The file at the URL was rebuilt smaller, or the .part is another file's.
    const api = new MockAPI();
    const content = new TextEncoder().encode("the rebuilt, shorter file");
    api.files["/files/r.bin"] = content;
    const dest = join(dir, "r.bin");
    await writeFile(`${dest}.part`, "x".repeat(100));
    await downloadFile("https://files.example/files/r.bin", dest, { fetch: api.fetch });
    assert.deepEqual(new Uint8Array(await readFile(dest)), content);
    assert.equal(await exists(`${dest}.part`), false);
    const [ranged, plain] = api.requests.slice(-2);
    assert.equal(ranged!.headers.get("range"), "bytes=100-");
    assert.equal(plain!.headers.get("range"), null);
  }));

/** A delta whose files, CHECKSUMS.sha256 among them, are on the file host. */
function deltaBundle(api: MockAPI, files: Record<string, string>): void {
  const lines = Object.entries(files).map(([p, c]) => `${sha256(c)}  ${p}`);
  const all: Record<string, string> = { ...files, "CHECKSUMS.sha256": lines.join("\n") + "\n" };
  api.bundles = [
    {
      id: "skewtape-delta-2026-11",
      name: "Delta 2026-11",
      description: "Changes from the October snapshot.",
      files: Object.entries(all).map(([p, c]) => ({ path: p, bytes: Buffer.byteLength(c), sha256: sha256(c) })),
    },
  ];
  for (const [p, c] of Object.entries(all)) api.files[`/skewtape-delta-2026-11/${p}`] = new TextEncoder().encode(c);
}

function keyed(api: MockAPI): Skewtape {
  return new Skewtape({ apiKey: "st_test_key", fetch: api.fetch });
}

test("sk.download.bundle fetches every file with a key, then skips those already there", () =>
  inTempDir(async (dir) => {
    const api = new MockAPI();
    deltaBundle(api, { "manifest.json": "{}", "changes/markets.parquet": "m".repeat(300) });
    const sk = keyed(api);
    const [b] = await sk.download.bundles();
    assert.equal(b!.id, "skewtape-delta-2026-11");
    const seen: string[] = [];
    const got = await sk.download.bundle("skewtape-delta-2026-11", dir, { fetch: api.fetch, onProgress: (p) => seen.push(p) });
    assert.equal(got, dir);
    assert.equal(await readFile(join(dir, "changes", "markets.parquet"), "utf8"), "m".repeat(300));
    assert.deepEqual(api.links.map(([, p]) => p).sort(), ["CHECKSUMS.sha256", "changes/markets.parquet", "manifest.json"]);
    assert.ok(seen.includes("changes/markets.parquet"));
    for (const r of api.requests) {
      if (new URL(r.url).host === "files.example") assert.equal(r.headers.get("x-api-key"), null, "the file host never sees the key");
      else assert.equal(r.headers.get("x-api-key"), "st_test_key");
    }
    const before = api.links.length;
    await sk.download.bundle("skewtape-delta-2026-11", dir, { fetch: api.fetch });
    assert.equal(api.links.length, before, "every file is there: no link asked for");
  }));

test("sk.download.file fetches one file by its bundle and path", () =>
  inTempDir(async (dir) => {
    const api = new MockAPI();
    deltaBundle(api, { "changes/markets.parquet": "x".repeat(10) });
    const sk = keyed(api);
    const dest = await sk.download.file("skewtape-delta-2026-11", "changes/markets.parquet", join(dir, "m.parquet"), { fetch: api.fetch });
    assert.equal(await readFile(dest, "utf8"), "x".repeat(10));
    assert.deepEqual(api.links, [["skewtape-delta-2026-11", "changes/markets.parquet"]]);
    const link = await sk.download.url("skewtape-delta-2026-11", "changes/markets.parquet");
    assert.equal(link.url, "https://files.example/skewtape-delta-2026-11/changes/markets.parquet");
    await assert.rejects(sk.download.file("skewtape-delta-2026-11", "nope.parquet", join(dir, "n"), { fetch: api.fetch }), (e: unknown) => e instanceof NotFoundError && /lists no file nope\.parquet/.test(e.message));
    await assert.rejects(sk.download.bundle("skewtape-history-2026-11", dir, { fetch: api.fetch }), (e: unknown) => e instanceof NotFoundError && /not among the bundles/.test(e.message));
  }));

test("sk.download.bundle refuses a path outside the folder", () =>
  inTempDir(async (dir) => {
    const api = new MockAPI();
    deltaBundle(api, { "../escape.bin": "no" });
    await assert.rejects(keyed(api).download.bundle("skewtape-delta-2026-11", join(dir, "b"), { fetch: api.fetch }), (e: unknown) => e instanceof SkewtapeError && /a path outside the folder/.test(e.message));
    assert.equal(await exists(join(dir, "escape.bin")), false);
    assert.deepEqual(api.links, []);
  }));

test("a key below Builder is a ForbiddenPlanError naming builder", async () => {
  const api = new MockAPI();
  api.errors["/v1/bundles"] = [403, { error: { code: "forbidden_plan", message: "Downloads with an API key need the builder plan; a History purchase downloads from the dashboard.", docs_url: "", request_id: "req_403", plan: "builder" } }];
  await assert.rejects(keyed(api).download.bundles(), (e: unknown) => e instanceof ForbiddenPlanError && e.plan === "builder");
});
