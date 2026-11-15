import assert from "node:assert/strict";
import { test } from "node:test";

import { hashTypedData, keccak256, recoverTypedDataAddress, stringToBytes } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { DFlowOrderRequest, POLYMARKET_EXCHANGES, PolymarketOrder, RouteError, Skewtape, geoblock, route, type PolymarketRoute } from "../src/index.js";
import { POLYMARKET_ORDER_TYPE, ROUTE_FIELDS, ZERO_BYTES32, dflowOrder, polymarketOrder } from "../src/route.js";
import { HYPERLIQUID_APPROVE_FIELDS } from "../src/route-hyperliquid.js";

const TS = 1_794_650_000_000; // Unix milliseconds, a fixed order time
// A builder code and Solana accounts made up for the tests (32 bytes of 0x01,
// 0x02 and 0x03, base58): none is anyone's. USDC is the mint DFlow's docs name.
const BUILDER = `0x${"5e".repeat(32)}`;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const OUTCOME = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";
const USER = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";
const FEES = "CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8";
const TOKEN = "71321045679252212594626385532706912750332728571942532289631379312455583992563";
const MAKER = `0x${"11".repeat(20)}`;

function order(overrides: Partial<PolymarketRoute> & Record<string, unknown> = {}): PolymarketOrder {
  return route({
    venue: "polymarket", exchange: "ctf", tokenId: TOKEN, side: "BUY", price: "0.52", size: "10", tickSize: "0.01",
    maker: MAKER, salt: 42, timestampMs: TS, ...overrides,
  } as PolymarketRoute);
}

const exchanges = Object.keys(POLYMARKET_EXCHANGES) as (keyof typeof POLYMARKET_EXCHANGES)[];

test("the signature verifies with a test key, on each exchange, with and without a builder", async () => {
  for (const exchange of exchanges) {
    for (const builder of [undefined, BUILDER]) {
      const account = privateKeyToAccount(generatePrivateKey()); // a throwaway key, never outside this test
      const o = order({ exchange, maker: account.address, ...(builder ? { builder } : {}) });
      const signature = await account.signTypedData(o.typedData);
      assert.equal(await recoverTypedDataAddress({ ...o.typedData, signature }), account.address);
      const ex = POLYMARKET_EXCHANGES[exchange];
      assert.deepEqual(o.typedData.domain, { name: "Polymarket CTF Exchange", version: ex.version, chainId: 137, verifyingContract: ex.verifyingContract });
      assert.equal(o.typedData.message.builder, builder ?? ZERO_BYTES32);
      const other = order({ exchange, maker: account.address, builder: `0x${"77".repeat(32)}` });
      assert.notEqual(await recoverTypedDataAddress({ ...other.typedData, signature }), account.address);
    }
  }
});

// The EIP-712 digest of one order on each exchange, pinned in both SDKs'
// tests (tests/test_route.py) so the two build the same order.
const DIGESTS = {
  ctf: "0xd01cab99a32572b67cdd22ea38047d898bf0d5095142eec629d41d99d379987d",
  neg_risk: "0x30a335287d830ace01ac9304bda470bba4e52c5893fe9d98188a26b16f73e93a",
  protocol_v2: "0x84157052c3d72f0110299420b613fd0c6aabe93536fc94db45fd971c26252063",
} as const;

test("the digest is the Python SDK's", () => {
  for (const exchange of exchanges) {
    assert.equal(hashTypedData(order({ exchange, builder: BUILDER }).typedData), DIGESTS[exchange], exchange);
  }
});

test("the Order type hashes to the exchange's ORDER_TYPEHASH", () => {
  const encoded = `Order(${POLYMARKET_ORDER_TYPE.map((f) => `${f.type} ${f.name}`).join(",")})`;
  assert.equal(keccak256(stringToBytes(encoded)), "0xbb86318a2138f5fa8ae32fbe8e659f8fcf13cc6ae4014a707893055433818589");
});

test("amounts follow the docs' rounding", () => {
  const cases: [Partial<PolymarketRoute>, bigint, bigint][] = [
    // The docs' examples (docs.polymarket.com/trading/place-orders.md).
    [{ side: "BUY", size: "10" }, 5_200_000n, 10_000_000n],
    [{ side: "BUY", orderType: "FOK", size: undefined, amount: "10" }, 10_000_000n, 19_230_700n],
    // A SELL gives shares and takes USD.
    [{ side: "SELL", size: "10" }, 10_000_000n, 5_200_000n],
    [{ side: "SELL", orderType: "FAK", price: "0.47", size: "3.3" }, 3_300_000n, 1_551_000n],
    // Shares round down to the size decimals.
    [{ side: "BUY", size: "10.559" }, 5_486_000n, 10_550_000n],
    // A USD amount past the amount decimals: up at +4, then down.
    [{ side: "BUY", orderType: "GTD", expiration: TS / 1000 + 3600, price: "0.333", tickSize: "0.001", size: "1.01" }, 336_330n, 1_010_000n],
    [{ side: "BUY", orderType: "FOK", price: "0.7", tickSize: "0.1", size: undefined, amount: "1" }, 1_000_000n, 1_428_000n],
    // A market BUY's amount rounds down to the size decimals too.
    [{ side: "BUY", orderType: "FAK", size: undefined, amount: "10.555" }, 10_550_000n, 20_288_400n],
  ];
  for (const [overrides, maker, taker] of cases) {
    const o = order(overrides);
    assert.deepEqual([o.typedData.message.makerAmount, o.typedData.message.takerAmount], [maker, taker], JSON.stringify(overrides));
  }
});

test("postBody is the docs' shape, and orderType and expiration are not signed", () => {
  const o = order({ builder: BUILDER, orderType: "GTD", expiration: TS / 1000 + 600 });
  const sig = `0x${"ab".repeat(65)}`;
  const body = o.postBody(sig, "api-key-id", { postOnly: true });
  assert.deepEqual(body, {
    deferExec: false,
    order: {
      builder: BUILDER, expiration: String(TS / 1000 + 600), maker: MAKER, makerAmount: "5200000", metadata: ZERO_BYTES32,
      salt: 42, side: "BUY", signature: sig, signatureType: 0, signer: MAKER, takerAmount: "10000000",
      timestamp: String(TS), tokenId: TOKEN,
    },
    orderType: "GTD",
    owner: "api-key-id",
    postOnly: true,
  });
  assert.ok(!("expiration" in o.typedData.message) && !("orderType" in o.typedData.message));
  const json = JSON.parse(o.typedDataJson());
  assert.equal(json.message.tokenId, TOKEN);
  assert.equal(json.types.EIP712Domain.length, 4);
  for (const bad of ["0x12", "ab".repeat(65)]) assert.throws(() => o.postBody(bad, "k"), RouteError);
  assert.throws(() => o.postBody(sig, ""), RouteError);
});

test("no default code", () => {
  assert.equal(order().typedData.message.builder, ZERO_BYTES32);
  assert.equal(order().typedData.message.metadata, ZERO_BYTES32);
  assert.ok(!("platformFeeScale" in dflowOrder({ venue: "kalshi_dflow", inputMint: USDC, outputMint: OUTCOME, amount: 1, userPublicKey: USER }).params));
});

test("signers and proxies", () => {
  const proxy = order({ signatureType: "POLY_PROXY", maker: `0x${"22".repeat(20)}`, signer: `0x${"33".repeat(20)}` });
  assert.equal(proxy.typedData.message.signatureType, 1);
  assert.equal(order({ signatureType: 2, signer: `0x${"33".repeat(20)}` }).typedData.message.signatureType, 2);
  assert.throws(() => order({ signatureType: "POLY_GNOSIS_SAFE" }), /signer/);
  assert.throws(() => order({ signer: `0x${"33".repeat(20)}` }), /signer must equal maker/);
  assert.throws(() => order({ signatureType: "POLY_1271" }), /ERC-7739/);
});

test("refusals", () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ exchange: "v2" }, /exchange/],
    [{ exchange: "toString" }, /exchange/],
    [{ exchange: "constructor" }, /exchange/],
    [{ tickSize: "toString" }, /tickSize/],
    [{ side: "HOLD" }, /side/],
    [{ orderType: "IOC" }, /orderType/],
    [{ tickSize: "0.02" }, /tickSize/],
    [{ price: "0.525" }, /tick/],
    [{ price: "0.0025", tickSize: "0.005" }, /tick/],
    [{ price: "0.523", tickSize: "0.005" }, /not on the 0.005 tick/],
    [{ price: "0" }, /tick/],
    [{ price: "1" }, /tick/],
    [{ price: 0.52 }, /float/],
    [{ price: "-0.5" }, /decimal/],
    [{ price: "5e-1" }, /decimal/],
    [{ size: undefined }, /sized by size/],
    [{ size: "0.001" }, /rounds to nothing/],
    [{ size: "1000000000000000" }, /below 10\^15/],
    [{ orderType: "FOK", size: undefined, amount: "1000000000000000.5" }, /below 10\^15/],
    [{ orderType: "FOK", size: "10" }, /amount/],
    [{ amount: "5" }, /amount is for a market BUY/],
    [{ maker: "0x123" }, /maker/],
    [{ builder: "0x1234" }, /builder/],
    [{ builder: "skewtape" }, /builder/],
    [{ metadata: `0x${"zz".repeat(32)}` }, /metadata/],
    [{ tokenId: "0x12" }, /tokenId/],
    [{ tokenId: (2n ** 256n).toString() }, /tokenId/],
    [{ salt: -1 }, /salt/],
    [{ salt: 2 ** 53 }, /salt/],
    [{ salt: 1.5 }, /salt/],
    [{ timestampMs: 0 }, /timestampMs/],
    [{ expiration: 5 }, /only a GTD/],
    [{ orderType: "GTD" }, /expiration/],
    [{ orderType: "GTD", expiration: TS / 1000 + 179 }, /three minutes/],
    [{ signatureType: 7 }, /signatureType/],
  ];
  for (const [overrides, match] of cases) {
    assert.throws(() => order(overrides), (err: unknown) => err instanceof RouteError && match.test(err.message), JSON.stringify(overrides));
  }
  // A tick of 0.005 takes prices on it.
  assert.equal(order({ price: "0.525", tickSize: "0.005" }).typedData.message.takerAmount, 10_000_000n);
});

test("salt and timestamp defaults", () => {
  const o = polymarketOrder({ venue: "polymarket", exchange: "ctf", tokenId: 1n, side: "SELL", price: "0.5", size: "1", tickSize: "0.1", maker: MAKER });
  assert.ok(o.typedData.message.salt >= 0n && o.typedData.message.salt < 2n ** 53n);
  assert.ok(o.typedData.message.timestamp > BigInt(TS));
  assert.equal(o.side, "SELL");
});

test("the DFlow request", () => {
  const req = route({
    venue: "kalshi_dflow", inputMint: USDC, outputMint: OUTCOME, amount: 25_000_000, userPublicKey: USER, slippageBps: "auto",
    predictionMarketSlippageBps: 150, platformFeeScale: 50, feeAccount: FEES,
  });
  assert.ok(req instanceof DFlowOrderRequest);
  assert.equal(req.url, "https://quote-api.dflow.net/order");
  assert.equal(req.apiKeyHeader, "x-api-key");
  assert.deepEqual(req.params, {
    inputMint: USDC, outputMint: OUTCOME, amount: "25000000", userPublicKey: USER, slippageBps: "auto",
    predictionMarketSlippageBps: "150", platformFeeScale: "50", feeAccount: FEES,
  });
  const q = new URL(req.fullUrl).searchParams;
  assert.equal(q.get("platformFeeScale"), "50");
  assert.equal(q.get("feeAccount"), FEES);
  const spot = dflowOrder({ venue: "kalshi_dflow", inputMint: USDC, outputMint: OUTCOME, amount: 1n, userPublicKey: USER, platformFeeBps: 25, feeAccount: FEES, platformFeeMode: "inputMint" });
  assert.equal(spot.params.platformFeeBps, "25");
  assert.equal(spot.params.platformFeeMode, "inputMint");
  const zero = dflowOrder({ venue: "kalshi_dflow", inputMint: USDC, outputMint: OUTCOME, amount: 1, userPublicKey: USER, platformFeeScale: 0 });
  assert.ok(!("platformFeeScale" in zero.params) && !("feeAccount" in zero.params));
});

test("DFlow refusals", () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ platformFeeScale: 1000, feeAccount: FEES }, /0 to 999/],
    [{ platformFeeScale: -1, feeAccount: FEES }, /0 to 999/],
    [{ platformFeeBps: 10_001, feeAccount: FEES }, /platformFeeBps/],
    [{ platformFeeScale: 5, platformFeeBps: 5, feeAccount: FEES }, /not both/],
    [{ platformFeeScale: 5 }, /feeAccount/],
    [{ feeAccount: FEES }, /without a fee/],
    [{ platformFeeScale: 5, feeAccount: `0x${"11".repeat(20)}` }, /base58/],
    [{ amount: 0 }, /amount/],
    [{ amount: 1.5 }, /amount/],
    [{ inputMint: "abc" }, /base58/],
    [{ userPublicKey: "1".repeat(44) }, /32 bytes/],
    [{ slippageBps: "max" }, /slippageBps/],
    [{ predictionMarketSlippageBps: 70_000 }, /predictionMarketSlippageBps/],
    [{ platformFeeMode: "usdc", platformFeeScale: 5, feeAccount: FEES }, /platformFeeMode/],
    [{ baseUrl: "http://quote-api.dflow.net" }, /https/],
  ];
  for (const [overrides, match] of cases) {
    assert.throws(
      () => dflowOrder({ venue: "kalshi_dflow", inputMint: USDC, outputMint: OUTCOME, amount: 1, userPublicKey: USER, ...overrides } as never),
      (err: unknown) => err instanceof RouteError && match.test(err.message),
      JSON.stringify(overrides),
    );
  }
});

test("route dispatches, and the client carries route and geoblock", () => {
  assert.ok(order() instanceof PolymarketOrder);
  assert.throws(() => route({ venue: "kalshi" } as never), /venue/);
  const sk = new Skewtape({ apiKey: "test-key" });
  assert.equal(sk.route, route);
  assert.equal(sk.geoblock, geoblock);
});

// A field that could carry a key: private keys, seeds, mnemonics, passwords;
// "key" alone too, but for a public key (DFlow's userPublicKey).
const KEYLIKE = /private|secret|mnemonic|seed|passphrase|password|wallet|(?<!public)key/i;

test("route takes no private key", () => {
  for (const [venue, fields] of Object.entries({ ...ROUTE_FIELDS, hyperliquidApproveBuilderFee: HYPERLIQUID_APPROVE_FIELDS })) {
    for (const f of fields) assert.ok(!KEYLIKE.test(f), `${venue}.${f}: a field named like a key`);
  }
  // At run time, from JavaScript or a cast: refused before anything is built.
  assert.throws(() => order({ privateKey: `0x${"01".repeat(32)}` }), /unknown field privateKey/);
  assert.throws(
    () => route({ venue: "kalshi_dflow", inputMint: USDC, outputMint: OUTCOME, amount: 1, userPublicKey: USER, secretKey: "x" } as never),
    /unknown field secretKey/,
  );
  // At compile time: the type has no such field.
  // @ts-expect-error privateKey is not a field of a route
  assert.throws(() => route({ venue: "polymarket", exchange: "ctf", tokenId: TOKEN, side: "BUY", price: "0.52", size: "1", tickSize: "0.01", maker: MAKER, privateKey: "0x" }));
});
