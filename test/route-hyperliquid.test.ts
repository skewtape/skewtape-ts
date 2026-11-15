import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { hashTypedData, keccak256 as viemKeccak, parseSignature, recoverAddress, recoverTypedDataAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { HyperliquidOrder, RouteError, hyperliquidApproveBuilderFee, route } from "../src/index.js";
import { keccak256, toHex } from "../src/keccak.js";
import { type Packable, packb } from "../src/msgpack.js";
import {
  HYPERLIQUID_EXCHANGE_URL,
  HYPERLIQUID_TESTNET_EXCHANGE_URL,
  type HyperliquidRoute,
  eip712Digest,
  hyperliquidActionHash,
  hyperliquidL1TypedData,
  hyperliquidOrder,
  hyperliquidOutcomeAsset,
} from "../src/route-hyperliquid.js";

const json = (name: string): any => JSON.parse(readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8"));
const VECTORS = json("./hyperliquid-vectors.json");
const MSGPACK = json("./msgpack-vectors.json");
// A builder made up for the tests (20 bytes of 0xab), never a real one.
const BUILDER = `0x${"ab".repeat(20)}` as const;
const NONCE = 1_794_650_000_000;

// The Python SDK's tests pin the same bytes (tests/test_route_hyperliquid.py).
const PINNED: Record<string, [Omit<HyperliquidRoute, "venue">, string, string]> = {
  sell_with_builder: [
    { outcome: 96, side: 0, isBuy: false, price: "0.55", size: "20", builder: BUILDER, builderFee: 10, nonce: 1794650000000 },
    "0x7e480cf09a96c267d6a302d5559b3121902d7f6641c47eb7ef0f020d065b4a28",
    "0x4189e1e75bcc6b2af1b6cfb0841f90d75a606c5e5d8bfd6d5beed18db8ae58f6",
  ],
  buy_no_builder: [
    { outcome: 96, side: 1, isBuy: true, price: "0.45", size: "12.5", tif: "Ioc", nonce: 1794650000001 },
    "0xfc89abfb3108cf57b9229bcb2ff4fc0179858ceb9f834711fc32067487da54f7",
    "0x01611ff2bc29687ab9a6ebe03a6e3a4a5af70206514e3bc84c00c0d88e935c22",
  ],
  cloid_vault_expires_testnet: [
    {
      outcome: 1234, side: 0, isBuy: true, price: "0.12345", size: "3", cloid: "0x000000000000000000000000000000FF",
      vaultAddress: "0x1719884eb866cb12b2287399b15f7db5e7d775ea", expiresAfter: 1794650060000, mainnet: false,
      nonce: 1794650000002, builder: BUILDER, builderFee: 1000,
    },
    "0xfb266752fc0436f2e6c72c0d99c75f0de3835920c82cd5a8ba1a3ebea7471a3b",
    "0x3a5f4c962445e289b33d875e41831bc5983c8ac82532366c7fcfc3bb0a976078",
  ],
};
const APPROVE_DIGEST = "0x579823df7a23b447738331dd9d5dcb439feb835ac98fd9e1b0abb7b5866f5a9c";

const order = (fields: Omit<HyperliquidRoute, "venue">): HyperliquidOrder => hyperliquidOrder({ venue: "hyperliquid", ...fields });

/** Seeded bytes (xorshift32), so a failure reproduces. */
function seededBytes(seed: number): (n: number) => Uint8Array {
  let x = seed >>> 0;
  return (n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      out[i] = x & 0xff;
    }
    return out;
  };
}

test("Keccak-256 and MessagePack give viem's and Python msgpack's bytes", () => {
  const bytes = seededBytes(3);
  for (const n of [...Array(300).keys(), 543, 544, 545, 1000]) {
    const data = bytes(n);
    assert.equal(toHex(keccak256(data)), viemKeccak(data), String(n));
  }
  for (const c of MSGPACK.cases as { value: Packable; hex: string }[]) {
    assert.equal(Buffer.from(packb(c.value)).toString("hex"), c.hex, JSON.stringify(c.value).slice(0, 40));
  }
  assert.equal(Buffer.from(packb(2 ** 40)).toString("hex"), "cf0000010000000000");
  assert.equal(Buffer.from(packb(-(2 ** 40))).toString("hex"), "d3ffffff0000000000");
  for (const bad of [1.5, Number.MAX_SAFE_INTEGER + 2, new Date(), new Uint8Array(2)]) {
    assert.throws(() => packb(bad as unknown as Packable), TypeError);
  }
});

test("the official SDK's own test vectors, byte for byte", async () => {
  const account = privateKeyToAccount(VECTORS.key);
  for (const c of VECTORS.connection_ids) assert.equal(hyperliquidActionHash(c.action, c.nonce, c.vault), c.connection_id, c.test);
  for (const v of VECTORS.l1_signatures) {
    const typed = hyperliquidL1TypedData(hyperliquidActionHash(v.action, v.nonce, v.vault), v.mainnet);
    const sig = parseSignature(await account.signTypedData(typed));
    assert.deepEqual([BigInt(sig.r), BigInt(sig.s), Number(sig.v)], [BigInt(v.r), BigInt(v.s), v.v], `${v.test} ${v.mainnet}`);
  }
  for (const u of VECTORS.user_signed) {
    // viem refuses the colon in the type name, so the digest is ours, and
    // the official signature of it is the check.
    const digest = eip712Digest({
      domain: { name: "HyperliquidSignTransaction", version: "1", chainId: u.signature_chain_id, verifyingContract: "0x0000000000000000000000000000000000000000" },
      types: { [u.primary_type]: u.types },
      primaryType: u.primary_type,
      message: u.message,
    });
    const sig = parseSignature(await account.sign({ hash: digest }));
    assert.deepEqual([BigInt(sig.r), BigInt(sig.s), Number(sig.v)], [BigInt(u.r), BigInt(u.s), u.v], u.test);
  }
  // Our digest is viem's for a type name viem takes.
  for (const v of VECTORS.l1_signatures) {
    const typed = hyperliquidL1TypedData(hyperliquidActionHash(v.action, v.nonce, v.vault), v.mainnet);
    assert.equal(eip712Digest(typed as unknown as Parameters<typeof eip712Digest>[0]), hashTypedData(typed));
  }
});

test("an outcome order: the asset id, the official wire, the builder last and lowercased", () => {
  const o = route({ venue: "hyperliquid", outcome: 96, side: 0, isBuy: false, price: "0.5500", size: "20.0", builder: BUILDER.toUpperCase().replace("0X", "0x"), builderFee: 10, nonce: NONCE });
  assert.ok(o instanceof HyperliquidOrder);
  assert.deepEqual(o.action, {
    type: "order",
    orders: [{ a: 100_000_960, b: false, p: "0.55", s: "20", r: false, t: { limit: { tif: "Gtc" } } }],
    grouping: "na",
    builder: { b: BUILDER, f: 10 },
  });
  assert.deepEqual(Object.keys(o.action), ["type", "orders", "grouping", "builder"]);
  assert.deepEqual(Object.keys((o.action.orders as Record<string, unknown>[])[0] ?? {}), ["a", "b", "p", "s", "r", "t"]);
  assert.deepEqual(o.typedData.message, { source: "a", connectionId: o.connectionId });
  assert.deepEqual(o.typedData.domain, { name: "Exchange", version: "1", chainId: 1337, verifyingContract: `0x${"00".repeat(20)}` });
  assert.equal(o.exchangeUrl, HYPERLIQUID_EXCHANGE_URL);
  assert.equal(hyperliquidOutcomeAsset(96, 1), 100_000_961);
  assert.equal(hyperliquidOutcomeAsset(1, 0), 100_000_010);
});

test("no builder by default; builder and fee go together", () => {
  const o = order({ outcome: 96, side: 1, isBuy: true, price: "0.45", size: "1", nonce: NONCE });
  assert.equal("builder" in o.action, false);
  assert.throws(() => order({ outcome: 96, side: 1, isBuy: true, price: "0.45", size: "1", builder: BUILDER }), /both, or neither/);
  assert.throws(() => order({ outcome: 96, side: 1, isBuy: true, price: "0.45", size: "1", builderFee: 10 }), /both, or neither/);
});

test("pinned bytes, the Python SDK's: connection id and EIP-712 digest", () => {
  for (const [name, [fields, connection, digest]] of Object.entries(PINNED)) {
    const o = order(fields);
    assert.equal(o.connectionId, connection, name);
    assert.equal(hashTypedData(o.typedData), digest, name);
    assert.equal(o.digest, digest, name);
  }
  const o = order(PINNED.cloid_vault_expires_testnet![0]);
  assert.equal((o.action.orders as Record<string, unknown>[])[0]?.c, "0x000000000000000000000000000000ff");
  assert.equal(o.typedData.message.source, "b");
  assert.equal(o.exchangeUrl, HYPERLIQUID_TESTNET_EXCHANGE_URL);
  assert.equal(o.vaultAddress, "0x1719884eb866cb12b2287399b15f7db5e7d775ea");
  assert.equal(o.expiresAfter, 1794650060000);
  assert.ok(o.typedDataJson().includes('"EIP712Domain"'));
});

test("a throwaway key signs; the signature recovers, and postBody is the official SDK's", async () => {
  const account = privateKeyToAccount(generatePrivateKey()); // never outside this test
  for (const [name, [fields]] of Object.entries(PINNED)) {
    const o = order(fields);
    const signature = await account.signTypedData(o.typedData);
    assert.equal(await recoverTypedDataAddress({ ...o.typedData, signature }), account.address, name);
    const sig = parseSignature(signature);
    assert.deepEqual(o.postBody(signature), {
      action: o.action,
      nonce: fields.nonce,
      signature: { r: `0x${BigInt(sig.r).toString(16)}`, s: `0x${BigInt(sig.s).toString(16)}`, v: Number(sig.v) },
      vaultAddress: fields.vaultAddress ?? null,
      expiresAfter: fields.expiresAfter ?? null,
    }, name);
    const low = `${signature.slice(0, 130)}${(Number(sig.v) - 27).toString(16).padStart(2, "0")}`;
    assert.equal((o.postBody(low).signature as { v: number }).v, Number(sig.v), "v given as 0 or 1");
  }
  const o = order(PINNED.sell_with_builder![0]);
  for (const bad of ["0x12", `0x${"00".repeat(64)}05`, 123]) assert.throws(() => o.postBody(bad as string), /signature/);
});

test("refusals", () => {
  const base: Omit<HyperliquidRoute, "venue"> = { outcome: 96, side: 0, isBuy: true, price: "0.5", size: "1", nonce: NONCE };
  const cases: [Partial<Record<keyof HyperliquidRoute, unknown>>, RegExp][] = [
    [{ outcome: -1 }, /outcome/],
    [{ outcome: 1.5 }, /outcome/],
    [{ outcome: 2 ** 53 }, /outcome/],
    [{ side: 2 }, /side/],
    [{ isBuy: "yes" }, /isBuy/],
    [{ tif: "GTC" }, /tif/],
    [{ reduceOnly: 1 }, /reduceOnly/],
    [{ price: 0.5 }, /float/],
    [{ price: "0" }, /above 0/],
    [{ price: "1e-3" }, /decimal/],
    [{ price: "0.123456" }, /5 significant/],
    [{ price: "0.000012345" }, /8 decimals/],
    [{ price: "0.00123", szDecimals: 6 }, /2 decimals/],
    [{ size: "-1" }, /decimal/],
    [{ size: "1.5", szDecimals: 0 }, /0 decimals/],
    [{ size: "0.000000001" }, /8 decimals/],
    [{ size: "1.0000000000000000000000000000001" }, /8 decimals/],
    [{ price: "0.50000000000000000000000000000001" }, /5 significant/],
    [{ szDecimals: 9 }, /szDecimals/],
    [{ cloid: "0x01" }, /cloid/],
    [{ builder: "0xabc", builderFee: 1 }, /builder/],
    [{ builder: BUILDER, builderFee: 1001 }, /builderFee/],
    [{ builder: BUILDER, builderFee: 1.5 }, /builderFee/],
    [{ nonce: 0 }, /nonce/],
    [{ vaultAddress: "vault" }, /vaultAddress/],
    [{ expiresAfter: -1 }, /expiresAfter/],
    [{ mainnet: "yes" }, /mainnet/],
  ];
  for (const [fields, re] of cases) {
    assert.throws(() => order({ ...base, ...fields } as Omit<HyperliquidRoute, "venue">), (e: unknown) => e instanceof RouteError && re.test(e.message), JSON.stringify(fields));
  }
  assert.throws(() => route({ venue: "hyperliquid", ...base, privateKey: `0x${"01".repeat(32)}` } as HyperliquidRoute), /unknown field privateKey/);
});

test("prices and sizes: 5 figures, an integer price always, szDecimals when given, no trailing zeros", () => {
  const wire = (fields: Partial<HyperliquidRoute>): Record<string, unknown> =>
    (order({ outcome: 1, side: 0, isBuy: true, price: "0.5", size: "1", nonce: NONCE, ...fields }).action.orders as Record<string, unknown>[])[0] ?? {};
  assert.equal(wire({ price: "0.12345" }).p, "0.12345");
  assert.equal(wire({ price: "123456" }).p, "123456");
  assert.equal(wire({ price: 7 }).p, "7");
  assert.equal(wire({ price: "0.50000" }).p, "0.5");
  assert.equal(wire({ price: "00.5" }).p, "0.5");
  assert.equal(wire({ price: "0.0001234", szDecimals: 1 }).p, "0.0001234");
  assert.equal(wire({ size: "1.25", szDecimals: 2 }).s, "1.25");
  assert.equal(wire({ size: "100" }).s, "100");
  assert.equal(wire({ size: 100 }).s, "100");
  assert.equal(wire({ size: "123456789012345678901234567890" }).s, "123456789012345678901234567890");
  assert.throws(() => wire({ price: "0.0001234", szDecimals: 2 }), /6 decimals/);
});

test("the default nonce is now", () => {
  const before = Date.now();
  const o = order({ outcome: 1, side: 0, isBuy: true, price: "0.5", size: "1" });
  assert.ok(o.nonce >= before && o.nonce <= Date.now());
});

test("approveBuilderFee: the typed data signing.py builds, recoverable, and its body", async () => {
  const a = hyperliquidApproveBuilderFee({ builder: BUILDER, maxFeeRate: "0.01%", signatureChainId: 42161, nonce: NONCE + 3 });
  assert.deepEqual(a.action, {
    type: "approveBuilderFee", hyperliquidChain: "Mainnet", signatureChainId: "0xa4b1", maxFeeRate: "0.01%", builder: BUILDER, nonce: NONCE + 3,
  });
  assert.equal(a.digest, APPROVE_DIGEST, "eth_account's digest, pinned in the Python SDK's tests");
  assert.throws(() => hashTypedData(a.typedData), /Struct type/, "viem refuses the type name: sign digest");
  const account = privateKeyToAccount(generatePrivateKey());
  const signature = await account.sign({ hash: a.digest });
  assert.equal(await recoverAddress({ hash: a.digest, signature }), account.address);
  const body = a.postBody(signature);
  assert.equal(body.vaultAddress, null);
  assert.equal(body.expiresAfter, null);
  assert.ok(a.typedDataJson().includes('"nonce":"1794650000003"'));
  const t = hyperliquidApproveBuilderFee({ builder: BUILDER, maxFeeRate: "1%", signatureChainId: 421614, mainnet: false, nonce: 1 });
  assert.equal(t.action.hyperliquidChain, "Testnet");
  assert.equal(t.action.signatureChainId, "0x66eee");
  assert.equal(t.exchangeUrl, HYPERLIQUID_TESTNET_EXCHANGE_URL);
  for (const [fields, re] of [
    [{ maxFeeRate: "0.01" }, /maxFeeRate/],
    [{ maxFeeRate: "1.5%" }, /at most 1%/],
    [{ maxFeeRate: "1.00000000000000001%" }, /at most 1%/],
    [{ signatureChainId: 0 }, /signatureChainId/],
    [{ builder: "0x12" }, /builder/],
    [{ mainnet: 1 }, /mainnet/],
  ] as const) {
    assert.throws(() => hyperliquidApproveBuilderFee({ builder: BUILDER, maxFeeRate: "0.01%", signatureChainId: 42161, nonce: 1, ...(fields as object) }), re);
  }
  assert.equal(hyperliquidApproveBuilderFee({ builder: BUILDER, maxFeeRate: "1.000%", signatureChainId: 42161, nonce: 1 }).action.maxFeeRate, "1.000%");
  // From JavaScript or a cast, a key is refused, never ignored.
  assert.throws(
    () => hyperliquidApproveBuilderFee({ builder: BUILDER, maxFeeRate: "0.01%", signatureChainId: 42161, privateKey: `0x${"01".repeat(32)}` } as never),
    /unknown field privateKey/,
  );
});
