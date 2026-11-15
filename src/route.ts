/**
 * sk.route: an unsigned order for the developer to sign and submit (F2,
 * ADR-0016, ARCHITECTURE 13.3).
 *
 * route() builds and checks an order, and stops there: it never signs, never
 * sends, never takes a private key, and needs no Skewtape key. Every code and
 * fee it carries is the developer's own: the Polymarket builder code, the
 * DFlow fee account and fee. Omitting them sends none, and no Skewtape value
 * exists in this package (a test scans it). The developer is responsible for
 * their users: who may trade where, and under which terms (sk.geoblock helps
 * with Polymarket's).
 *
 *     const order = route({
 *       venue: "polymarket", exchange: "ctf", tokenId: "7132...", side: "BUY",
 *       price: "0.52", size: "10", tickSize: "0.01", maker: "0xYourAddress",
 *       builder: "0xYourBuilderCode", // optional, yours
 *     });
 *     const signature = await walletClient.signTypedData(order.typedData);
 *     const body = order.postBody(signature, yourClobApiKeyId);
 */

import { RouteError } from "./errors.js";
import { HYPERLIQUID_FIELDS, HyperliquidOrder, type HyperliquidRoute, hyperliquidOrder } from "./route-hyperliquid.js";

export { RouteError };

/** A table's own entry for key, never one inherited from Object.prototype ("toString", "constructor"). */
function own<T>(table: Record<string, T>, key: unknown): T | undefined {
  return typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined;
}

// --- exact decimals ---------------------------------------------------------

/** value = n / 10^s, n >= 0: prices and amounts never touch a float. */
interface Dec {
  n: bigint;
  s: number;
}

const pow10 = (k: number): bigint => 10n ** BigInt(k);

function parseDec(name: string, value: unknown): Dec {
  if (typeof value !== "string") {
    throw new RouteError(`${name}: pass a decimal string such as "0.52" (a number is a float, not exact)`);
  }
  const m = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!m) throw new RouteError(`${name}: ${JSON.stringify(value)} is not a non-negative decimal`);
  const frac = m[2] ?? "";
  return { n: BigInt((m[1] ?? "") + frac), s: frac.length };
}

function normalize(d: Dec): Dec {
  let { n, s } = d;
  while (s > 0 && n % 10n === 0n) {
    n /= 10n;
    s -= 1;
  }
  return { n, s };
}

const places = (d: Dec): number => normalize(d).s;
const cmp = (a: Dec, b: Dec): number => {
  const x = a.n * pow10(b.s);
  const y = b.n * pow10(a.s);
  return x < y ? -1 : x > y ? 1 : 0;
};
const mul = (a: Dec, b: Dec): Dec => ({ n: a.n * b.n, s: a.s + b.s });
const sub = (a: Dec, b: Dec): Dec => {
  const s = Math.max(a.s, b.s);
  return { n: a.n * pow10(s - a.s) - b.n * pow10(s - b.s), s };
};

function roundDown(d: Dec, p: number): Dec {
  return d.s <= p ? { n: d.n * pow10(p - d.s), s: p } : { n: d.n / pow10(d.s - p), s: p };
}

function roundUp(d: Dec, p: number): Dec {
  if (d.s <= p) return { n: d.n * pow10(p - d.s), s: p };
  const q = pow10(d.s - p);
  return { n: (d.n + q - 1n) / q, s: p };
}

/** a / b rounded up to p places, exactly. */
function divUp(a: Dec, b: Dec, p: number): Dec {
  const num = a.n * pow10(b.s + p);
  const den = b.n * pow10(a.s);
  return { n: (num + den - 1n) / den, s: p };
}

const toString = (d: Dec): string => {
  const x = normalize(d);
  const str = x.n.toString().padStart(x.s + 1, "0");
  return x.s ? `${str.slice(0, -x.s)}.${str.slice(-x.s)}` : str;
};

// --- Polymarket ---------------------------------------------------------------

/**
 * The V2 order the exchange hashes (Polymarket/ctf-exchange-v2 @ 5c65f2d,
 * src/exchange/libraries/Structs.sol,
 * ORDER_TYPEHASH 0xbb86318a...818589), the same type
 * docs.polymarket.com/trading/place-orders.md gives. `signature` is not
 * hashed, and `expiration` is not part of the order: it rides in the POST body.
 */
export const POLYMARKET_ORDER_TYPE = [
  { name: "salt", type: "uint256" },
  { name: "maker", type: "address" },
  { name: "signer", type: "address" },
  { name: "tokenId", type: "uint256" },
  { name: "makerAmount", type: "uint256" },
  { name: "takerAmount", type: "uint256" },
  { name: "side", type: "uint8" },
  { name: "signatureType", type: "uint8" },
  { name: "timestamp", type: "uint256" },
  { name: "metadata", type: "bytes32" },
  { name: "builder", type: "bytes32" },
] as const;

export const EIP712_DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
] as const;

export const POLYMARKET_DOMAIN_NAME = "Polymarket CTF Exchange";
export const POLYGON_CHAIN_ID = 137;

/**
 * The exchange that verifies the order, and its domain version, by book
 * (place-orders.md, "Create the Order Typed Data"; addresses also on
 * docs.polymarket.com/resources/contracts.md, Polygon 137): the CTF exchange
 * and the neg risk CTF exchange sign with version "2", a Protocol V2 book
 * ("version": "v2" in the market's data, ExchangeV3) with "3". The developer
 * names it: route() never guesses which book a token trades on.
 */
export const POLYMARKET_EXCHANGES = {
  ctf: { version: "2", verifyingContract: "0xE111180000d2663C0091e4f400237545B87B996B" },
  neg_risk: { version: "2", verifyingContract: "0xe2222d279d744050d28e00520010520000310F59" },
  protocol_v2: { version: "3", verifyingContract: "0xe3333700cA9d93003F00f0F71f8515005F6c00Aa" },
} as const;
export type PolymarketExchange = keyof typeof POLYMARKET_EXCHANGES;

/** Side and SignatureType (Structs.sol): BUY 0, SELL 1; EOA 0, POLY_PROXY 1, POLY_GNOSIS_SAFE 2, POLY_1271 3. */
export const POLYMARKET_SIDES = { BUY: 0, SELL: 1 } as const;
export const POLYMARKET_SIGNATURE_TYPES = { EOA: 0, POLY_PROXY: 1, POLY_GNOSIS_SAFE: 2, POLY_1271: 3 } as const;
export type PolymarketOrderType = "GTC" | "GTD" | "FOK" | "FAK";
const ORDER_TYPES: readonly PolymarketOrderType[] = ["GTC", "GTD", "FOK", "FAK"];

/** Price, size and amount decimals by tick size (place-orders.md, "Rounding"). */
export const POLYMARKET_TICKS: Readonly<Record<string, readonly [number, number, number]>> = {
  "0.1": [1, 2, 3],
  "0.01": [2, 2, 4],
  "0.005": [3, 2, 5],
  "0.0025": [4, 2, 6],
  "0.001": [3, 2, 5],
  "0.0001": [4, 2, 6],
};

/** Six-decimal base units: "1_000_000 is one pUSD or one share" (migrate/polymarket-v2/contract-integrations.md). */
export const POLYMARKET_DECIMALS = 6;
/** A size or amount (shares or USD) at or above 10^15 is refused, as in the Python SDK, which needs the bound for its decimal context. */
export const POLYMARKET_MAX_SIZE = 10n ** 15n;

function sized(name: string, value: string): Dec {
  const d = parseDec(name, value);
  if (cmp(d, { n: POLYMARKET_MAX_SIZE, s: 0 }) >= 0) throw new RouteError(`${name}: below 10^15, not ${value}`);
  return d;
}
/** A GTD order's expiration is Unix seconds at least three minutes ahead (place-orders.md). */
export const POLYMARKET_GTD_MIN_SECONDS = 180;
export const MAX_SAFE_SALT = 2 ** 53 - 1;
export const ZERO_BYTES32 = `0x${"00".repeat(32)}` as const;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;

type Hex = `0x${string}`;

function address(name: string, value: unknown): Hex {
  if (typeof value !== "string" || !ADDRESS.test(value)) {
    throw new RouteError(`${name}: ${JSON.stringify(value)} is not a 0x-prefixed 20-byte address`);
  }
  return value as Hex;
}

function bytes32(name: string, value: unknown): Hex {
  if (typeof value !== "string" || !BYTES32.test(value)) {
    throw new RouteError(`${name}: ${JSON.stringify(value)} is not a 0x-prefixed 32-byte hex value`);
  }
  return value as Hex;
}

function wholeNumber(name: string, value: unknown, max: bigint): bigint {
  if (typeof value === "bigint") {
    if (value < 0n || value > max) throw new RouteError(`${name}: out of range`);
    return value;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && BigInt(value) <= max) return BigInt(value);
  throw new RouteError(`${name}: an integer from 0 to ${max}`);
}

/** The docs' third rounding step: a USD amount with more than the amount decimals is rounded up to amount + 4, then down to amount. */
function usd(d: Dec, amountDecimals: number): Dec {
  if (places(d) > amountDecimals) {
    d = roundUp(d, amountDecimals + 4);
    if (places(d) > amountDecimals) d = roundDown(d, amountDecimals);
  }
  return d;
}

const units = (d: Dec): bigint => roundDown(d, POLYMARKET_DECIMALS).n;

/**
 * makerAmount and takerAmount in six-decimal units, by the docs' rounding: a
 * BUY gives USD and takes shares, a SELL the reverse. A limit order (GTC, GTD)
 * and a market SELL (FOK, FAK) are sized in shares; a market BUY in USD to
 * spend, at most `price` a share.
 */
export function polymarketAmounts(
  side: "BUY" | "SELL",
  price: string,
  tickSize: string,
  orderType: PolymarketOrderType,
  sizing: { size?: string | undefined; amount?: string | undefined },
): { makerAmount: bigint; takerAmount: bigint } {
  const tick = own(POLYMARKET_TICKS, tickSize);
  if (!tick) throw new RouteError(`tickSize: one of ${Object.keys(POLYMARKET_TICKS).join(", ")}, the book's tick size`);
  const [, sizeDec, amountDec] = tick;
  const p = parseDec("price", price);
  if (orderType === "FOK" || orderType === "FAK" ? side === "BUY" : false) {
    if (sizing.amount === undefined || sizing.size !== undefined) {
      throw new RouteError("a market BUY (FOK, FAK) is sized by amount, the USD to spend, not size");
    }
    const maker = roundDown(sized("amount", sizing.amount), sizeDec);
    if (maker.n === 0n) throw new RouteError(`amount ${sizing.amount} rounds to nothing at ${sizeDec} decimals`);
    // maker / price, rounded up past the +4 decimals the docs round at, then by usd().
    const taker = usd(divUp(maker, p, amountDec + 8), amountDec);
    return { makerAmount: units(maker), takerAmount: units(taker) };
  }
  if (sizing.size === undefined || sizing.amount !== undefined) {
    throw new RouteError("this order is sized by size, the shares; amount is for a market BUY only");
  }
  const shares = roundDown(sized("size", sizing.size), sizeDec);
  if (shares.n === 0n) throw new RouteError(`size ${sizing.size} rounds to nothing at ${sizeDec} decimals`);
  const value = usd(mul(shares, p), amountDec);
  return side === "BUY"
    ? { makerAmount: units(value), takerAmount: units(shares) }
    : { makerAmount: units(shares), takerAmount: units(value) };
}

/** The EIP-712 typed data of a Polymarket order, as viem's signTypedData takes it; ethers v6 takes its domain, types and message as three arguments. */
export interface PolymarketTypedData {
  domain: { name: string; version: string; chainId: number; verifyingContract: Hex };
  types: { Order: typeof POLYMARKET_ORDER_TYPE };
  primaryType: "Order";
  message: {
    salt: bigint;
    maker: Hex;
    signer: Hex;
    tokenId: bigint;
    makerAmount: bigint;
    takerAmount: bigint;
    side: number;
    signatureType: number;
    timestamp: bigint;
    metadata: Hex;
    builder: Hex;
  };
}

/**
 * An unsigned Polymarket V2 order. Sign `typedData` (EIP-712, the `Order`
 * primary type) with the signer's wallet, then post `postBody(signature,
 * owner)` to the CLOB's POST /order with your own CLOB credentials. Nothing
 * here was signed or sent.
 */
export class PolymarketOrder {
  readonly venue = "polymarket" as const;

  constructor(
    readonly typedData: PolymarketTypedData,
    readonly orderType: PolymarketOrderType,
    /** Unix seconds for a GTD order, 0 otherwise; not signed. */
    readonly expiration: number,
    readonly side: "BUY" | "SELL",
  ) {}

  /** The typed data as eth_signTypedData_v4 takes it: JSON, the EIP712Domain type included, integers as decimal strings. */
  typedDataJson(): string {
    const { domain, message } = this.typedData;
    return JSON.stringify({
      types: { EIP712Domain: EIP712_DOMAIN_TYPE, Order: POLYMARKET_ORDER_TYPE },
      primaryType: "Order",
      domain,
      message: Object.fromEntries(Object.entries(message).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
    });
  }

  /**
   * The JSON body of POST /order (place-orders.md): the order with its
   * signature, amounts and timestamp as strings, the salt a number, the side a
   * word; `owner` is your CLOB API key's id. orderType and expiration are not
   * part of what was signed.
   */
  postBody(signature: string, owner: string, options: { deferExec?: boolean; postOnly?: boolean } = {}): Record<string, unknown> {
    if (typeof signature !== "string" || !SIGNATURE.test(signature)) {
      throw new RouteError("signature: a 0x-prefixed 65-byte signature over typedData");
    }
    if (typeof owner !== "string" || !owner) throw new RouteError("owner: your CLOB API key's id");
    const m = this.typedData.message;
    const body: Record<string, unknown> = {
      deferExec: options.deferExec ?? false,
      order: {
        builder: m.builder,
        expiration: String(this.expiration),
        maker: m.maker,
        makerAmount: m.makerAmount.toString(),
        metadata: m.metadata,
        salt: Number(m.salt),
        side: this.side,
        signature,
        signatureType: m.signatureType,
        signer: m.signer,
        takerAmount: m.takerAmount.toString(),
        timestamp: m.timestamp.toString(),
        tokenId: m.tokenId.toString(),
      },
      orderType: this.orderType,
      owner,
    };
    if (options.postOnly !== undefined) body.postOnly = options.postOnly;
    return body;
  }
}

/**
 * A Polymarket order to build (ARCHITECTURE 13.3). exchange: the book's
 * exchange, which sets the EIP-712 domain. tokenId: the outcome's asset id.
 * price: the limit price, on the tick; for a market BUY the most you pay a
 * share. size: shares (a limit order, a market SELL). amount: USD to spend (a
 * market BUY only). tickSize: the book's tick size. maker: the address that
 * funds the order. signer: the address that signs, the maker itself for an
 * EOA (the default) or the owner of the proxy or Safe. builder: your
 * Polymarket builder code (bytes32), carried in the signed order; omitted, the
 * order carries the zero code, none. orderType: GTC, GTD (expiration in Unix
 * seconds, at least three minutes ahead), FOK or FAK.
 */
export interface PolymarketRoute {
  venue: "polymarket";
  exchange: PolymarketExchange;
  tokenId: string | bigint;
  side: "BUY" | "SELL";
  price: string;
  tickSize: string;
  maker: string;
  size?: string;
  amount?: string;
  orderType?: PolymarketOrderType;
  signatureType?: keyof typeof POLYMARKET_SIGNATURE_TYPES | 0 | 1 | 2 | 3;
  signer?: string;
  builder?: string;
  metadata?: string;
  expiration?: number;
  salt?: number | bigint;
  timestampMs?: number;
}

/** The fields each venue's order takes: anything else, a private key above all, is refused. */
export const ROUTE_FIELDS = {
  polymarket: [
    "venue", "exchange", "tokenId", "side", "price", "tickSize", "maker", "size", "amount", "orderType",
    "signatureType", "signer", "builder", "metadata", "expiration", "salt", "timestampMs",
  ],
  kalshi_dflow: [
    "venue", "inputMint", "outputMint", "amount", "userPublicKey", "slippageBps", "predictionMarketSlippageBps",
    "platformFeeScale", "platformFeeBps", "platformFeeMode", "feeAccount", "baseUrl",
  ],
  hyperliquid: HYPERLIQUID_FIELDS,
} as const;

function onlyFields(venue: keyof typeof ROUTE_FIELDS, input: object): void {
  const known: readonly string[] = ROUTE_FIELDS[venue];
  const unknown = Object.keys(input).filter((k) => !known.includes(k));
  if (unknown.length) throw new RouteError(`${venue}: unknown field ${unknown.join(", ")}; route() takes no key and nothing else`);
}

function randomSalt(): bigint {
  const words = new Uint32Array(2);
  globalThis.crypto.getRandomValues(words);
  return ((BigInt(words[0] ?? 0) & 0x1fffffn) << 32n) | BigInt(words[1] ?? 0);
}

export function polymarketOrder(input: PolymarketRoute): PolymarketOrder {
  onlyFields("polymarket", input);
  const ex = own(POLYMARKET_EXCHANGES, input.exchange);
  if (!ex) throw new RouteError(`exchange: one of ${Object.keys(POLYMARKET_EXCHANGES).join(", ")}, the book's exchange (no default)`);
  const side = typeof input.side === "string" ? (input.side.toUpperCase() as "BUY" | "SELL") : input.side;
  if (side !== "BUY" && side !== "SELL") throw new RouteError("side: BUY or SELL");
  const orderType = input.orderType ?? "GTC";
  if (!ORDER_TYPES.includes(orderType)) throw new RouteError(`orderType: one of ${ORDER_TYPES.join(", ")}`);
  const tick = own(POLYMARKET_TICKS, input.tickSize);
  if (!tick) throw new RouteError(`tickSize: one of ${Object.keys(POLYMARKET_TICKS).join(", ")}, the book's tick size`);
  const tickDec = parseDec("tickSize", input.tickSize);
  const price = parseDec("price", input.price);
  const one: Dec = { n: 1n, s: 0 };
  // On the tick: price / tick is a whole number.
  const onTick = (price.n * pow10(tickDec.s)) % (tickDec.n * pow10(price.s)) === 0n;
  if (!onTick || cmp(price, tickDec) < 0 || cmp(price, sub(one, tickDec)) > 0) {
    throw new RouteError(`price ${input.price} is not on the ${input.tickSize} tick between ${input.tickSize} and ${toString(sub(one, tickDec))}`);
  }
  const { makerAmount, takerAmount } = polymarketAmounts(side, input.price, input.tickSize, orderType, { size: input.size, amount: input.amount });

  const sigInput = input.signatureType ?? "EOA";
  const sigType = typeof sigInput === "string" ? POLYMARKET_SIGNATURE_TYPES[sigInput] : sigInput;
  if (sigType !== 0 && sigType !== 1 && sigType !== 2 && sigType !== 3) {
    throw new RouteError(`signatureType: one of ${Object.keys(POLYMARKET_SIGNATURE_TYPES).join(", ")} or 0 to 3`);
  }
  if (sigType === 3) {
    throw new RouteError(
      "signatureType POLY_1271 (a Deposit Wallet): its order is signed as an ERC-7739 TypedDataSign wrapper, which route() does not build; sign it with Polymarket's own client",
    );
  }
  const maker = address("maker", input.maker);
  let signer: Hex;
  if (input.signer === undefined) {
    if (sigType !== 0) throw new RouteError("signer: the address that owns the proxy or Safe and signs (required unless EOA)");
    signer = maker;
  } else {
    signer = address("signer", input.signer);
  }
  if (sigType === 0 && signer.toLowerCase() !== maker.toLowerCase()) {
    throw new RouteError("an EOA order is signed by its maker: signer must equal maker");
  }
  const token = typeof input.tokenId === "bigint" ? input.tokenId.toString() : input.tokenId;
  if (typeof token !== "string" || !/^\d+$/.test(token) || BigInt(token) >= 2n ** 256n) {
    throw new RouteError("tokenId: the outcome's asset id, a decimal uint256");
  }
  const builder = input.builder === undefined ? ZERO_BYTES32 : bytes32("builder", input.builder);
  const metadata = input.metadata === undefined ? ZERO_BYTES32 : bytes32("metadata", input.metadata);
  const ts = input.timestampMs ?? Date.now();
  if (!Number.isSafeInteger(ts) || ts <= 0) throw new RouteError("timestampMs: Unix milliseconds");
  let expiration = 0;
  if (orderType === "GTD") {
    if (!Number.isSafeInteger(input.expiration) || (input.expiration ?? 0) < Math.floor(ts / 1000) + POLYMARKET_GTD_MIN_SECONDS) {
      throw new RouteError("expiration: a GTD order's Unix seconds, at least three minutes after the order's timestamp");
    }
    expiration = input.expiration as number;
  } else if (input.expiration !== undefined && input.expiration !== 0) {
    throw new RouteError(`expiration: only a GTD order has one; a ${orderType} order sends 0`);
  }
  const salt = input.salt === undefined ? randomSalt() : wholeNumber("salt", input.salt, BigInt(MAX_SAFE_SALT));

  return new PolymarketOrder(
    {
      domain: { name: POLYMARKET_DOMAIN_NAME, version: ex.version, chainId: POLYGON_CHAIN_ID, verifyingContract: ex.verifyingContract },
      types: { Order: POLYMARKET_ORDER_TYPE },
      primaryType: "Order",
      message: {
        salt,
        maker,
        signer,
        tokenId: BigInt(token),
        makerAmount,
        takerAmount,
        side: POLYMARKET_SIDES[side],
        signatureType: sigType,
        timestamp: BigInt(ts),
        metadata,
        builder,
      },
    },
    orderType,
    expiration,
    side,
  );
}

// --- DFlow --------------------------------------------------------------------

/**
 * The Trading API that returns the unsigned transaction: GET /order on
 * https://quote-api.dflow.net (pond.dflow.net/get-started/endpoints.md), with
 * the developer's own key in the x-api-key header ("All calls to the
 * production endpoints must use an API key", pond.dflow.net/get-started/api-key.md).
 */
export const DFLOW_TRADING_API = "https://quote-api.dflow.net";
export const DFLOW_API_KEY_HEADER = "x-api-key";
/**
 * platformFeeScale: "Optional platform fee scale for World prediction market
 * swaps and async prediction market swaps, with 3 decimals ... Must be >= 0 and
 * < 1000. For example, a value of 50 means 0.050." platformFeeBps: a fixed fee
 * in basis points, for spot trades (pond.dflow.net/spot/trading/platform-fees.md).
 */
export const DFLOW_FEE_SCALE_MAX = 999;
export const DFLOW_FEE_BPS_MAX = 10_000;
const DFLOW_FEE_MODES = ["outputMint", "inputMint"] as const;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function solanaAddress(name: string, value: unknown): string {
  if (typeof value !== "string" || value.length < 32 || value.length > 44 || [...value].some((c) => !BASE58.includes(c))) {
    throw new RouteError(`${name}: ${JSON.stringify(value)} is not a base58 Solana address`);
  }
  let n = 0n;
  for (const c of value) n = n * 58n + BigInt(BASE58.indexOf(c));
  let bytes = n === 0n ? 0 : Math.ceil(n.toString(16).length / 2);
  bytes += value.length - value.replace(/^1+/, "").length;
  if (bytes !== 32) throw new RouteError(`${name}: ${JSON.stringify(value)} does not decode to 32 bytes`);
  return value;
}

/**
 * The request that returns an unsigned DFlow transaction: GET `url` with
 * `params` and your own DFlow key in the x-api-key header. The response's
 * `transaction` (base64) is for your user to sign and submit. Nothing was
 * sent: route() never calls DFlow.
 */
export class DFlowOrderRequest {
  readonly venue = "kalshi_dflow" as const;
  readonly apiKeyHeader = DFLOW_API_KEY_HEADER;

  constructor(
    readonly url: string,
    readonly params: Readonly<Record<string, string>>,
  ) {}

  get fullUrl(): string {
    return `${this.url}?${new URLSearchParams(this.params).toString()}`;
  }
}

/**
 * A DFlow order to build, for tokenized Kalshi outcome tokens or any DFlow
 * trade, carrying the developer's own fee (ARCHITECTURE 13.3). amount: the
 * input amount in the input mint's base units. userPublicKey: your user's
 * wallet, so the response carries the transaction to sign. platformFeeScale:
 * your fee for a prediction market swap, 0 to 999 in thousandths (DFlow's
 * platformFeeScale; its docs give no formula). Or platformFeeBps: a fixed fee
 * in basis points, DFlow's spot fee. Either needs feeAccount, your token
 * account for the fee mint (the stablecoin for a prediction market swap),
 * which must exist before the trade. With no fee, none is sent.
 */
export interface DFlowRoute {
  venue: "kalshi_dflow";
  inputMint: string;
  outputMint: string;
  amount: number | bigint;
  userPublicKey: string;
  slippageBps?: number | "auto";
  predictionMarketSlippageBps?: number;
  platformFeeScale?: number;
  platformFeeBps?: number;
  platformFeeMode?: "outputMint" | "inputMint";
  feeAccount?: string;
  baseUrl?: string;
}

function intIn(name: string, value: unknown, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new RouteError(`${name}: an integer from 0 to ${max}`);
  }
  return value;
}

export function dflowOrder(input: DFlowRoute): DFlowOrderRequest {
  onlyFields("kalshi_dflow", input);
  const params: Record<string, string> = {
    inputMint: solanaAddress("inputMint", input.inputMint),
    outputMint: solanaAddress("outputMint", input.outputMint),
  };
  const amount = input.amount;
  if (!(typeof amount === "bigint" ? amount > 0n : Number.isSafeInteger(amount) && amount > 0)) {
    throw new RouteError("amount: a positive integer, in the input mint's base units");
  }
  params.amount = amount.toString();
  params.userPublicKey = solanaAddress("userPublicKey", input.userPublicKey);
  if (input.slippageBps !== undefined) {
    if (input.slippageBps !== "auto") intIn('slippageBps (or "auto")', input.slippageBps, 65535);
    params.slippageBps = String(input.slippageBps);
  }
  if (input.predictionMarketSlippageBps !== undefined) {
    params.predictionMarketSlippageBps = String(intIn("predictionMarketSlippageBps", input.predictionMarketSlippageBps, 65535));
  }
  if (input.platformFeeScale !== undefined && input.platformFeeBps !== undefined) {
    throw new RouteError("platformFeeScale (a prediction market swap) or platformFeeBps (spot), not both");
  }
  let fee = 0;
  if (input.platformFeeScale !== undefined) {
    fee = intIn("platformFeeScale (in thousandths, 50 is 0.050)", input.platformFeeScale, DFLOW_FEE_SCALE_MAX);
    if (fee) params.platformFeeScale = String(fee);
  }
  if (input.platformFeeBps !== undefined) {
    fee = intIn("platformFeeBps", input.platformFeeBps, DFLOW_FEE_BPS_MAX);
    if (fee) params.platformFeeBps = String(fee);
  }
  if (fee && input.feeAccount === undefined) {
    throw new RouteError("feeAccount: your token account for the fee mint; DFlow requires it with a fee");
  }
  if (!fee && input.feeAccount !== undefined) {
    throw new RouteError("feeAccount without a fee: DFlow collects nothing, so send neither");
  }
  if (input.feeAccount !== undefined) params.feeAccount = solanaAddress("feeAccount", input.feeAccount);
  if (input.platformFeeMode !== undefined) {
    if (!DFLOW_FEE_MODES.includes(input.platformFeeMode)) throw new RouteError(`platformFeeMode: one of ${DFLOW_FEE_MODES.join(", ")}`);
    params.platformFeeMode = input.platformFeeMode;
  }
  const base = input.baseUrl ?? DFLOW_TRADING_API;
  if (typeof base !== "string" || !base.startsWith("https://")) throw new RouteError("baseUrl: an https URL of DFlow's Trading API");
  return new DFlowOrderRequest(`${base.replace(/\/+$/, "")}/order`, params);
}

// --- route --------------------------------------------------------------------

export type RouteInput = PolymarketRoute | DFlowRoute | HyperliquidRoute;

/**
 * An unsigned order for `venue` ("polymarket", "kalshi_dflow" or
 * "hyperliquid", a HIP-4 outcome), with the developer's own builder code or
 * fee. It never signs, never sends, and takes no private key.
 */
export function route(order: PolymarketRoute): PolymarketOrder;
export function route(order: DFlowRoute): DFlowOrderRequest;
export function route(order: HyperliquidRoute): HyperliquidOrder;
export function route(order: RouteInput): PolymarketOrder | DFlowOrderRequest | HyperliquidOrder;
export function route(order: RouteInput): PolymarketOrder | DFlowOrderRequest | HyperliquidOrder {
  if (order.venue === "polymarket") return polymarketOrder(order);
  if (order.venue === "kalshi_dflow") return dflowOrder(order);
  if (order.venue === "hyperliquid") return hyperliquidOrder(order);
  throw new RouteError(`venue: one of ${Object.keys(ROUTE_FIELDS).join(", ")}`);
}
