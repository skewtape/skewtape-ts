/**
 * sk.route for Hyperliquid's HIP-4 outcome markets (E21-T3): an unsigned
 * order, with the developer's own builder code, for the developer to sign.
 *
 * An order is an L1 action: its MessagePack bytes, the nonce, the vault flag
 * and expiresAfter are hashed with Keccak-256, and the hash is signed as a
 * "phantom agent" under the EIP-712 domain "Exchange" on chain 1337 (the
 * signing page and the official Python SDK's signing.py, read 14 Nov 2026). A
 * wallet that only signs for its own chain will not sign chain 1337: L1
 * actions are signed by a key the developer holds, usually an API wallet the
 * user approved. Nothing here signs, sends or takes a key.
 *
 * A builder code is the developer's: {"b": address, "f": fee in tenths of a
 * basis point}. The user approves a maximum fee for that builder first, with
 * their main wallet (hyperliquidApproveBuilderFee builds that request,
 * unsigned). With no builder, the order carries none: no default code exists.
 *
 *     const order = route({
 *       venue: "hyperliquid", outcome: 96, side: 0, isBuy: false,
 *       price: "0.55", size: "20", builder: "0xYourBuilder", builderFee: 10,
 *     });
 *     const signature = await apiWallet.signTypedData(order.typedData);
 *     const body = order.postBody(signature); // POST to HYPERLIQUID_EXCHANGE_URL
 *
 * Fees, read 14 Nov 2026. The HIP-4 page: "Fees are currently zero for outcome
 * markets for initial testing. However, builder codes do work the same as
 * normal spot trading, where builders earn builder fees on sell orders that
 * specify their builder code." The fees page: "Outcome trading only charges
 * fees when closing or settling, not when opening outcome positions." The two
 * do not agree, and the testnet-only deployer page says builder fees also
 * apply to buy orders, best effort; the order is the same either way.
 */

import { RouteError } from "./errors.js";
import { keccak256, toHex } from "./keccak.js";
import { type Packable, packb } from "./msgpack.js";

type Hex = `0x${string}`;

/** Endpoints the developer posts to ("Exchange endpoint"); route never calls them. */
export const HYPERLIQUID_EXCHANGE_URL = "https://api.hyperliquid.xyz/exchange";
export const HYPERLIQUID_TESTNET_EXCHANGE_URL = "https://api.hyperliquid-testnet.xyz/exchange";

/** "Outcome asset ID: 100_000_000 + encoding", encoding = 10 * outcome + side (api/asset-ids). */
export const HYPERLIQUID_OUTCOME_ASSET_BASE = 100_000_000;

/** The L1 action's EIP-712 domain and type (signing.py, l1_payload). */
export const HYPERLIQUID_L1_DOMAIN = {
  name: "Exchange",
  version: "1",
  chainId: 1337,
  verifyingContract: "0x0000000000000000000000000000000000000000",
} as const;
export const HYPERLIQUID_AGENT_TYPE = [
  { name: "source", type: "string" },
  { name: "connectionId", type: "bytes32" },
] as const;

/** Time in force: "Alo" adds liquidity only, "Ioc" takes what crosses now (a market order is an Ioc at the worst price accepted). */
export const HYPERLIQUID_TIFS = ["Gtc", "Ioc", "Alo"] as const;
export type HyperliquidTif = (typeof HYPERLIQUID_TIFS)[number];

/**
 * "Prices can have up to 5 significant figures, but no more than MAX_DECIMALS
 * - szDecimals decimal places where MAX_DECIMALS is 6 for perps and 8 for
 * spot" (api/tick-and-lot-size). Outcomes trade like spot, so 8.
 */
export const HYPERLIQUID_PRICE_SIG_FIGS = 5;
export const HYPERLIQUID_SPOT_MAX_DECIMALS = 8;

/** "at most 0.1% on perps and 1% on spot" in tenths of a basis point: spot's 1% is 1000; outcomes inherit spot's behaviour. */
export const HYPERLIQUID_BUILDER_FEE_MAX = 1000;

export const HYPERLIQUID_SIGN_DOMAIN_NAME = "HyperliquidSignTransaction";
export const HYPERLIQUID_APPROVE_BUILDER_FEE_TYPE = [
  { name: "hyperliquidChain", type: "string" },
  { name: "maxFeeRate", type: "string" },
  { name: "builder", type: "address" },
  { name: "nonce", type: "uint64" },
] as const;

const EIP712_DOMAIN = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
] as const;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;
const CLOID = /^0x[0-9a-fA-F]{32}$/;
const DECIMAL = /^(\d+)(?:\.(\d+))?$/;
const U64 = 2n ** 64n;

/** The fields a Hyperliquid route takes; anything else, a key above all, is refused. */
export const HYPERLIQUID_FIELDS = [
  "venue", "outcome", "side", "isBuy", "price", "size", "tif", "reduceOnly", "cloid", "builder", "builderFee",
  "szDecimals", "nonce", "vaultAddress", "expiresAfter", "mainnet",
] as const;

/** The fields hyperliquidApproveBuilderFee takes; anything else, a key above all, is refused. */
export const HYPERLIQUID_APPROVE_FIELDS = ["builder", "maxFeeRate", "signatureChainId", "nonce", "mainnet"] as const;

/** Refuses a field not in known: from JavaScript or a cast, a privateKey would otherwise be ignored silently. */
function onlyFields(what: string, input: object, known: readonly string[]): void {
  const unknown = Object.keys(input).filter((k) => !known.includes(k));
  if (unknown.length) throw new RouteError(`${what}: unknown field ${unknown.join(", ")}; it takes no key and nothing else`);
}

/**
 * A HIP-4 outcome order to build: side 0 or 1 of `outcome` (coin "#960" is
 * outcome 96, side 0). isBuy buys that side's token, else sells it. price and
 * size: decimal strings (or integers); the price has at most 5 significant
 * figures (an integer price always passes) and at most 8 - szDecimals
 * decimals, the size at most szDecimals decimals. The docs do not give an
 * outcome's szDecimals: pass it to check the order here, else only the 5
 * figures and 8 decimals are checked and the venue rejects the rest. builder
 * and builderFee (tenths of a basis point, at most 1000) are your own and go
 * together; with neither, the order carries no builder. nonce: milliseconds,
 * now by default. vaultAddress: a vault or subaccount you trade for.
 * expiresAfter: milliseconds after which the venue drops the action.
 */
export interface HyperliquidRoute {
  venue: "hyperliquid";
  outcome: number;
  side: 0 | 1;
  isBuy: boolean;
  price: string | number;
  size: string | number;
  tif?: HyperliquidTif;
  reduceOnly?: boolean;
  cloid?: string;
  builder?: string;
  builderFee?: number;
  szDecimals?: number;
  nonce?: number;
  vaultAddress?: string;
  expiresAfter?: number;
  mainnet?: boolean;
}

/** An L1 action's typed data, as viem's signTypedData takes it; ethers v6 takes its domain, types and message as three arguments. */
export interface HyperliquidL1TypedData {
  domain: typeof HYPERLIQUID_L1_DOMAIN;
  types: { Agent: typeof HYPERLIQUID_AGENT_TYPE };
  primaryType: "Agent";
  message: { source: "a" | "b"; connectionId: Hex };
}

export interface HyperliquidApproveTypedData {
  domain: { name: string; version: string; chainId: number; verifyingContract: Hex };
  types: { "HyperliquidTransaction:ApproveBuilderFee": typeof HYPERLIQUID_APPROVE_BUILDER_FEE_TYPE };
  primaryType: "HyperliquidTransaction:ApproveBuilderFee";
  message: { hyperliquidChain: "Mainnet" | "Testnet"; maxFeeRate: string; builder: Hex; nonce: bigint };
}

type Action = { [key: string]: Packable };

/** The order's asset id for side (0 or 1) of outcome: 100_000_000 + 10 * outcome + side. */
export function hyperliquidOutcomeAsset(outcome: number, side: number): number {
  if (!Number.isSafeInteger(outcome) || outcome < 0) throw new RouteError(`outcome: a non-negative integer, not ${JSON.stringify(outcome)}`);
  if (side !== 0 && side !== 1) throw new RouteError(`side: 0 or 1 (the outcome's two sides), not ${JSON.stringify(side)}`);
  const asset = HYPERLIQUID_OUTCOME_ASSET_BASE + 10 * outcome + side;
  if (!Number.isSafeInteger(asset)) throw new RouteError("outcome: too large");
  return asset;
}

interface Num {
  wire: string; // no trailing zeros, no exponent
  decimals: number;
  significant: number;
  integer: boolean;
}

function num(name: string, value: unknown): Num {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new RouteError(`${name}: pass a decimal string, not the float ${value}`);
    text = String(value);
  } else if (typeof value === "string") {
    text = value;
  } else {
    throw new RouteError(`${name}: a decimal string`);
  }
  const m = DECIMAL.exec(text);
  if (!m) throw new RouteError(`${name}: ${JSON.stringify(value)} is not a decimal number`);
  const int = (m[1] ?? "").replace(/^0+(?=\d)/, "");
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (/^0*$/.test(int + frac)) throw new RouteError(`${name}: must be above 0, not ${JSON.stringify(value)}`);
  const digits = (int + frac).replace(/^0+/, "");
  // As Decimal.normalize counts them: an integer's trailing zeros are not significant.
  const significant = frac ? digits.length : digits.replace(/0+$/, "").length;
  return { wire: frac ? `${int}.${frac}` : int, decimals: frac.length, significant, integer: !frac };
}

function address(name: string, value: unknown): Hex {
  if (typeof value !== "string" || !ADDRESS.test(value)) throw new RouteError(`${name}: ${JSON.stringify(value)} is not a 0x-prefixed 20-byte address`);
  return value.toLowerCase() as Hex;
}

function u64(name: string, value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new RouteError(`${name}: ${what}`);
  return value;
}

function be8(n: number): Uint8Array {
  const out = new Uint8Array(8);
  let v = BigInt(n) % U64;
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const hexBytes = (hex: string): Uint8Array => Uint8Array.from(hex.slice(2).match(/../g) ?? [], (b) => Number.parseInt(b, 16));

/**
 * Keccak-256 of the action's MessagePack bytes, the nonce (8 bytes, big
 * endian), the vault flag (0x00, or 0x01 and the vault's 20 bytes) and, when
 * set, 0x00 and expiresAfter (8 bytes): signing.py's action_hash.
 */
export function hyperliquidActionHash(action: Action, nonce: number, vaultAddress?: string | null, expiresAfter?: number | null): Hex {
  const parts = [packb(action), be8(nonce), vaultAddress ? concat(Uint8Array.of(1), hexBytes(vaultAddress)) : Uint8Array.of(0)];
  if (expiresAfter !== undefined && expiresAfter !== null) parts.push(Uint8Array.of(0), be8(expiresAfter));
  return toHex(keccak256(concat(...parts)));
}

/** The typed data of an L1 action's phantom agent: source "a" on mainnet, "b" on testnet. */
export function hyperliquidL1TypedData(connectionId: Hex, mainnet = true): HyperliquidL1TypedData {
  return { domain: HYPERLIQUID_L1_DOMAIN, types: { Agent: HYPERLIQUID_AGENT_TYPE }, primaryType: "Agent", message: { source: mainnet ? "a" : "b", connectionId } };
}

function splitSignature(signature: unknown): { r: string; s: string; v: number } {
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) {
    throw new RouteError("signature: the 65-byte 0x-prefixed signature (r, s, v) of typedData");
  }
  let v = Number.parseInt(signature.slice(130, 132), 16);
  if (v < 27) v += 27;
  if (v !== 27 && v !== 28) throw new RouteError(`signature: v is ${signature.slice(130, 132)}, not 27 or 28 (or 0 or 1)`);
  // As the official SDK sends it: r and s as 0x hex without leading zeros, v a number.
  const hex = (h: string): string => `0x${BigInt(`0x${h}`).toString(16)}`;
  return { r: hex(signature.slice(2, 66)), s: hex(signature.slice(66, 130)), v };
}

type Field = { readonly name: string; readonly type: string };

function word(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0 && n > 0n; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function encodeField(type: string, value: unknown): Uint8Array {
  if (type === "string") return keccak256(new TextEncoder().encode(String(value)));
  if (type === "bytes32") return hexBytes(String(value));
  if (type === "address") return word(BigInt(String(value)));
  if (/^uint\d+$/.test(type)) return word(BigInt(value as bigint | number | string));
  throw new RouteError(`EIP-712: type ${type} is not one this package hashes`);
}

function hashStruct(name: string, fields: readonly Field[], value: Record<string, unknown>): Uint8Array {
  const typeHash = keccak256(new TextEncoder().encode(`${name}(${fields.map((f) => `${f.type} ${f.name}`).join(",")})`));
  return keccak256(concat(typeHash, ...fields.map((f) => encodeField(f.type, value[f.name]))));
}

/**
 * The EIP-712 digest of flat typed data (strings, addresses, unsigned
 * integers, bytes32), computed here: viem's signTypedData refuses the type
 * name "HyperliquidTransaction:ApproveBuilderFee" (a colon), so a viem key
 * signs this digest instead (account.sign({ hash: digest })).
 */
export function eip712Digest(typed: { domain: Record<string, unknown>; types: Record<string, readonly Field[]>; primaryType: string; message: Record<string, unknown> }): Hex {
  const fields = typed.types[typed.primaryType];
  if (!fields) throw new RouteError(`EIP-712: no type ${typed.primaryType}`);
  return toHex(
    keccak256(concat(Uint8Array.of(0x19, 0x01), hashStruct("EIP712Domain", EIP712_DOMAIN, typed.domain), hashStruct(typed.primaryType, fields, typed.message))),
  );
}

function typedJson(typed: { domain: object; types: object; primaryType: string; message: object }): string {
  return JSON.stringify(
    { types: { EIP712Domain: EIP712_DOMAIN, ...typed.types }, primaryType: typed.primaryType, domain: typed.domain, message: typed.message },
    (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
  );
}

/**
 * An unsigned Hyperliquid order. Sign `typedData` with the key that trades
 * (an API wallet), then POST `postBody(signature)` to `exchangeUrl`. Nothing
 * here was signed or sent.
 */
export class HyperliquidOrder {
  readonly venue = "hyperliquid" as const;

  constructor(
    readonly action: Action,
    readonly nonce: number,
    readonly connectionId: Hex,
    readonly typedData: HyperliquidL1TypedData,
    readonly vaultAddress: Hex | null,
    readonly expiresAfter: number | null,
    readonly exchangeUrl: string,
  ) {}

  /** The typed data as eth_signTypedData_v4 takes it: JSON, the EIP712Domain type included. */
  typedDataJson(): string {
    return typedJson(this.typedData);
  }

  /** The EIP-712 digest of typedData, for a signer that signs a hash. */
  get digest(): Hex {
    return eip712Digest(this.typedData as unknown as Parameters<typeof eip712Digest>[0]);
  }

  /** The POST /exchange body: action, nonce, the signature split as the official SDK sends it, vaultAddress and expiresAfter. */
  postBody(signature: string): Record<string, unknown> {
    return { action: this.action, nonce: this.nonce, signature: splitSignature(signature), vaultAddress: this.vaultAddress, expiresAfter: this.expiresAfter };
  }
}

export function hyperliquidOrder(input: HyperliquidRoute): HyperliquidOrder {
  onlyFields("hyperliquid", input, HYPERLIQUID_FIELDS);
  const asset = hyperliquidOutcomeAsset(input.outcome, input.side);
  if (typeof input.isBuy !== "boolean") throw new RouteError("isBuy: true to buy the side's token, false to sell it");
  const reduceOnly = input.reduceOnly ?? false;
  if (typeof reduceOnly !== "boolean") throw new RouteError("reduceOnly: true or false");
  const tif = input.tif ?? "Gtc";
  if (!HYPERLIQUID_TIFS.includes(tif)) throw new RouteError(`tif: one of ${HYPERLIQUID_TIFS.join(", ")}`);
  const sz = input.szDecimals;
  if (sz !== undefined && (!Number.isInteger(sz) || sz < 0 || sz > HYPERLIQUID_SPOT_MAX_DECIMALS)) {
    throw new RouteError(`szDecimals: an integer from 0 to ${HYPERLIQUID_SPOT_MAX_DECIMALS}`);
  }
  const maxPriceDecimals = HYPERLIQUID_SPOT_MAX_DECIMALS - (sz ?? 0);
  const maxSizeDecimals = sz ?? HYPERLIQUID_SPOT_MAX_DECIMALS;
  const price = num("price", input.price);
  if (!price.integer) {
    if (price.significant > HYPERLIQUID_PRICE_SIG_FIGS) throw new RouteError(`price: at most ${HYPERLIQUID_PRICE_SIG_FIGS} significant figures, not ${price.wire}`);
    if (price.decimals > maxPriceDecimals) throw new RouteError(`price: at most ${maxPriceDecimals} decimals, not ${price.wire}`);
  }
  const size = num("size", input.size);
  if (size.decimals > maxSizeDecimals) throw new RouteError(`size: at most ${maxSizeDecimals} decimals, not ${size.wire}`);
  const wire: Action = { a: asset, b: input.isBuy, p: price.wire, s: size.wire, r: reduceOnly, t: { limit: { tif } } };
  if (input.cloid !== undefined) {
    if (typeof input.cloid !== "string" || !CLOID.test(input.cloid)) throw new RouteError("cloid: a 0x-prefixed 128-bit hex string");
    wire.c = input.cloid.toLowerCase();
  }
  const action: Action = { type: "order", orders: [wire], grouping: "na" };
  if ((input.builder === undefined) !== (input.builderFee === undefined)) {
    throw new RouteError("builder and builderFee: both, or neither (no default builder exists)");
  }
  if (input.builder !== undefined) {
    const b = address("builder", input.builder);
    const f = input.builderFee;
    if (typeof f !== "number" || !Number.isInteger(f) || f < 0 || f > HYPERLIQUID_BUILDER_FEE_MAX) {
      throw new RouteError(`builderFee: tenths of a basis point, an integer from 0 to ${HYPERLIQUID_BUILDER_FEE_MAX} (1%, spot's cap)`);
    }
    action.builder = { b, f };
  }
  const nonce = input.nonce === undefined ? Date.now() : u64("nonce", input.nonce, "milliseconds since the epoch, a positive integer");
  const vault = input.vaultAddress === undefined ? null : address("vaultAddress", input.vaultAddress);
  const expires = input.expiresAfter === undefined ? null : u64("expiresAfter", input.expiresAfter, "milliseconds since the epoch, a positive integer");
  const mainnet = input.mainnet ?? true;
  if (typeof mainnet !== "boolean") throw new RouteError("mainnet: true or false");
  const connectionId = hyperliquidActionHash(action, nonce, vault, expires);
  return new HyperliquidOrder(
    action,
    nonce,
    connectionId,
    hyperliquidL1TypedData(connectionId, mainnet),
    vault,
    expires,
    mainnet ? HYPERLIQUID_EXCHANGE_URL : HYPERLIQUID_TESTNET_EXCHANGE_URL,
  );
}

/**
 * An unsigned approveBuilderFee: the user's main wallet signs `typedData`
 * once per builder before orders carry its code. A browser wallet signs
 * `typedDataJson()` with eth_signTypedData_v4. viem's signTypedData refuses
 * the type name (it holds a colon): a viem key signs `digest` instead.
 */
export class HyperliquidApproveBuilderFee {
  constructor(
    readonly action: Record<string, string | number>,
    readonly nonce: number,
    readonly typedData: HyperliquidApproveTypedData,
    readonly exchangeUrl: string,
  ) {}

  typedDataJson(): string {
    return typedJson(this.typedData);
  }

  /** The EIP-712 digest of typedData (see the class comment). */
  get digest(): Hex {
    return eip712Digest(this.typedData as unknown as Parameters<typeof eip712Digest>[0]);
  }

  /** The POST /exchange body; a user-signed action takes no vault and no expiresAfter. */
  postBody(signature: string): Record<string, unknown> {
    return { action: this.action, nonce: this.nonce, signature: splitSignature(signature), vaultAddress: null, expiresAfter: null };
  }
}

/**
 * The unsigned approveBuilderFee the user's main wallet signs once before
 * orders carry `builder`'s code. maxFeeRate: a percent string ("0.001%" is
 * f=1, the official SDK's example; at most "1%"). signatureChainId: the chain
 * the wallet signs on (42161, 0xa4b1, for Arbitrum One, the docs' example).
 */
export function hyperliquidApproveBuilderFee(input: {
  builder: string;
  maxFeeRate: string;
  signatureChainId: number;
  nonce?: number;
  mainnet?: boolean;
}): HyperliquidApproveBuilderFee {
  onlyFields("hyperliquid approveBuilderFee", input, HYPERLIQUID_APPROVE_FIELDS);
  const builder = address("builder", input.builder);
  const rate = input.maxFeeRate;
  const m = typeof rate === "string" ? /^(\d+)(?:\.(\d+))?%$/.exec(rate) : null;
  if (!m) throw new RouteError('maxFeeRate: a percent string such as "0.01%"');
  // Compared exactly, as Python's Decimal does: above 1 is a whole part above
  // 1, or 1 with any nonzero decimal.
  const whole = BigInt(m[1] ?? "0");
  if (whole > 1n || (whole === 1n && /[1-9]/.test(m[2] ?? ""))) throw new RouteError("maxFeeRate: at most 1% (spot's cap; outcomes inherit it)");
  const chainId = input.signatureChainId;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new RouteError("signatureChainId: the chain id the signing wallet is on, a positive integer");
  const mainnet = input.mainnet ?? true;
  if (typeof mainnet !== "boolean") throw new RouteError("mainnet: true or false");
  const nonce = input.nonce === undefined ? Date.now() : u64("nonce", input.nonce, "milliseconds since the epoch, a positive integer");
  const chain = mainnet ? "Mainnet" : "Testnet";
  return new HyperliquidApproveBuilderFee(
    { type: "approveBuilderFee", hyperliquidChain: chain, signatureChainId: `0x${chainId.toString(16)}`, maxFeeRate: rate, builder, nonce },
    nonce,
    {
      domain: { name: HYPERLIQUID_SIGN_DOMAIN_NAME, version: "1", chainId, verifyingContract: "0x0000000000000000000000000000000000000000" },
      types: { "HyperliquidTransaction:ApproveBuilderFee": HYPERLIQUID_APPROVE_BUILDER_FEE_TYPE },
      primaryType: "HyperliquidTransaction:ApproveBuilderFee",
      message: { hyperliquidChain: chain, maxFeeRate: rate, builder, nonce: BigInt(nonce) },
    },
    mainnet ? HYPERLIQUID_EXCHANGE_URL : HYPERLIQUID_TESTNET_EXCHANGE_URL,
  );
}
