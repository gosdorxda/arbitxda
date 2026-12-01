/**
 * Official Orca Whirlpool swap quotes on the user's sim click only.
 * Math: @orca-so/whirlpools-core (swapQuoteByInputToken).
 * State: whirlpool + tick arrays via SOL_RPC_URL (getAccountInfo / getMultipleAccounts).
 * No unofficial HTTP quote API; Jupiter is not used as the quote source.
 */
import { getTickArrayStartTickIndex, swapQuoteByInputToken, _TICK_ARRAY_SIZE, type TickArrayFacade, type TickFacade, type WhirlpoolFacade } from "@orca-so/whirlpools-core";
import { createHash } from "node:crypto";
import { hasRpcEnv, rpcCall } from "./rpc-endpoints";

export const ORCA_WHIRLPOOL_PROGRAM = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const SOL_RPC_ENV = "SOL_RPC_URL";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function encodeBase58(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const size = Math.ceil(((bytes.length - zeros) * 138) / 100) + 1;
  const b = new Uint8Array(size);
  let length = 0;
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i];
    let j = 0;
    for (let k = size - 1; (carry !== 0 || j < length) && k >= 0; k -= 1, j += 1) {
      carry += 256 * b[k];
      b[k] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    length = j;
  }
  let it = size - length;
  while (it < size && b[it] === 0) it += 1;
  let out = "1".repeat(zeros);
  for (; it < size; it += 1) out += B58[b[it]];
  return out;
}

function decodeBase58(str: string): Buffer {
  let num = BigInt(0);
  for (const ch of str) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error("base58");
    num = num * BigInt(58) + BigInt(i);
  }
  let hex = num.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const body = Buffer.from(hex, "hex");
  let zeros = 0;
  for (const ch of str) {
    if (ch !== "1") break;
    zeros += 1;
  }
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

const ED25519_P = BigInt(2) ** BigInt(255) - BigInt(19);
const ED25519_D = BigInt(37095705934669439343138083508754565189542113879843219016388785533085940283555);

function modP(a: bigint): bigint {
  const r = a % ED25519_P;
  return r < BigInt(0) ? r + ED25519_P : r;
}

function powmod(x: bigint, e: bigint): bigint {
  let r = BigInt(1);
  let b = x;
  let p = e;
  while (p > BigInt(0)) {
    if (p & BigInt(1)) r = modP(r * b);
    b = modP(b * b);
    p >>= BigInt(1);
  }
  return r;
}

function isOnCurve(pk: Uint8Array): boolean {
  if (pk.length !== 32) return false;
  const cloned = Uint8Array.from(pk);
  const sign = cloned[31] >> 7;
  cloned[31] &= 127;
  let y = BigInt(0);
  for (let i = 31; i >= 0; i -= 1) y = (y << BigInt(8)) + BigInt(cloned[i]);
  if (y >= ED25519_P) return false;
  const y2 = modP(y * y);
  const u = modP(y2 - BigInt(1));
  const v = modP(ED25519_D * y2 + BigInt(1));
  const x2 = modP(u * powmod(v, ED25519_P - BigInt(2)));
  if (x2 === BigInt(0)) return sign === 0;
  return powmod(x2, (ED25519_P - BigInt(1)) / BigInt(2)) === BigInt(1);
}

function findPda(seeds: Buffer[], programId: Buffer): Buffer {
  for (let bump = 255; bump >= 0; bump -= 1) {
    const preimage = Buffer.concat([...seeds, Buffer.from([bump]), programId, Buffer.from("ProgramDerivedAddress")]);
    const hash = createHash("sha256").update(preimage).digest();
    if (!isOnCurve(hash)) return hash;
  }
  throw new Error("PDA tidak ditemukan");
}

function tickArrayPda(whirlpool: Buffer, startTickIndex: number, programId: Buffer): string {
  const addr = findPda([Buffer.from("tick_array"), whirlpool, Buffer.from(String(startTickIndex))], programId);
  return encodeBase58(addr);
}

function readU16(buf: Buffer, off: number): number {
  return buf.readUInt16LE(off);
}
function readI32(buf: Buffer, off: number): number {
  return buf.readInt32LE(off);
}
function readU64(buf: Buffer, off: number): bigint {
  return buf.readBigUInt64LE(off);
}
function readU128(buf: Buffer, off: number): bigint {
  const lo = buf.readBigUInt64LE(off);
  const hi = buf.readBigUInt64LE(off + 8);
  return lo + (hi << BigInt(64));
}
function readI128(buf: Buffer, off: number): bigint {
  const u = readU128(buf, off);
  const sign = BigInt(1) << BigInt(127);
  return u & sign ? u - (BigInt(1) << BigInt(128)) : u;
}

type ParsedWhirlpool = {
  facade: WhirlpoolFacade;
  tokenMintA: string;
  tokenMintB: string;
  tickSpacing: number;
  tickCurrentIndex: number;
};

function parseWhirlpool(data: Buffer): ParsedWhirlpool {
  if (data.length < 261) throw new Error("akun whirlpool terlalu pendek");
  const tickSpacing = readU16(data, 41);
  const feeRate = readU16(data, 45);
  const protocolFeeRate = readU16(data, 47);
  const liquidity = readU128(data, 49);
  const sqrtPrice = readU128(data, 65);
  const tickCurrentIndex = readI32(data, 81);
  const feeGrowthGlobalA = readU128(data, 165);
  const feeGrowthGlobalB = readU128(data, 245);
  const rewardLastUpdatedTimestamp = data.length >= 269 ? readU64(data, 261) : BigInt(0);
  const feeTierIndexSeed = Uint8Array.from(data.subarray(43, 45));
  const rewardInfos = [];
  // WhirlpoolRewardInfo is 128 bytes starting at 269: mint 32, vault 32, authority 32, emissions 16, growth 16
  for (let i = 0; i < 3; i += 1) {
    const off = 269 + i * 128 + 96;
    rewardInfos.push({
      emissionsPerSecondX64: data.length >= off + 16 ? readU128(data, off) : BigInt(0),
      growthGlobalX64: data.length >= off + 32 ? readU128(data, off + 16) : BigInt(0),
    });
  }
  return {
    facade: {
      feeTierIndexSeed,
      tickSpacing,
      feeRate,
      protocolFeeRate,
      liquidity,
      sqrtPrice,
      tickCurrentIndex,
      feeGrowthGlobalA,
      feeGrowthGlobalB,
      rewardLastUpdatedTimestamp,
      rewardInfos,
    },
    tokenMintA: encodeBase58(data.subarray(101, 133)),
    tokenMintB: encodeBase58(data.subarray(181, 213)),
    tickSpacing,
    tickCurrentIndex,
  };
}

const TICK_SIZE = 113;
const TICKS_START = 12; // 8 disc + 4 start_tick_index

function emptyTick(): TickFacade {
  return {
    initialized: false,
    liquidityNet: BigInt(0),
    liquidityGross: BigInt(0),
    feeGrowthOutsideA: BigInt(0),
    feeGrowthOutsideB: BigInt(0),
    rewardGrowthsOutside: [BigInt(0), BigInt(0), BigInt(0)],
  };
}

function parseTickArray(data: Buffer | null, startTickIndex: number): TickArrayFacade {
  const size = _TICK_ARRAY_SIZE();
  if (!data || data.length < TICKS_START + size * TICK_SIZE) {
    return { startTickIndex, ticks: Array.from({ length: size }, emptyTick) };
  }
  const start = readI32(data, 8);
  const ticks: TickFacade[] = [];
  for (let i = 0; i < size; i += 1) {
    const off = TICKS_START + i * TICK_SIZE;
    ticks.push({
      initialized: data[off] !== 0,
      liquidityNet: readI128(data, off + 1),
      liquidityGross: readU128(data, off + 17),
      feeGrowthOutsideA: readU128(data, off + 33),
      feeGrowthOutsideB: readU128(data, off + 49),
      rewardGrowthsOutside: [readU128(data, off + 65), readU128(data, off + 81), readU128(data, off + 97)],
    });
  }
  return { startTickIndex: start, ticks };
}

function accountB64(value: unknown): Buffer | null {
  const acc = value as { data?: [string, string] | string } | null;
  const data = acc?.data;
  if (Array.isArray(data) && typeof data[0] === "string") {
    try {
      return Buffer.from(data[0], data[1] === "base58" ? "utf8" : "base64");
    } catch {
      return null;
    }
  }
  if (typeof data === "string") {
    try {
      return Buffer.from(data, "base64");
    } catch {
      return null;
    }
  }
  return null;
}

export type OrcaQuoteOk = { outRaw: bigint; inRaw: bigint; feeRaw: bigint; usedFetchedTicks: boolean };
export type OrcaQuoteErr = { error: string };

export async function quoteOrcaWhirlpool(opts: {
  pool: string;
  inputMint: string;
  amountInRaw: bigint;
}): Promise<OrcaQuoteOk | OrcaQuoteErr> {
  if (!hasRpcEnv(SOL_RPC_ENV)) return { error: "Orca quote butuh SOL_RPC_URL" };
  if (opts.amountInRaw <= BigInt(0)) return { error: "jumlah 0" };
  try {
    const info = (await rpcCall({
      envName: SOL_RPC_ENV,
      method: "getAccountInfo",
      params: [opts.pool, { encoding: "base64", commitment: "confirmed" }],
      priority: "high",
      timeoutMs: 8_000,
    })) as { value?: unknown };
    const buf = accountB64(info?.value);
    if (!buf) return { error: "akun whirlpool tidak ada" };
    const parsed = parseWhirlpool(buf);
    const tokenA = parsed.tokenMintA;
    const tokenB = parsed.tokenMintB;
    const specifiedA = opts.inputMint === tokenA ? true : opts.inputMint === tokenB ? false : null;
    if (specifiedA == null) return { error: "mint input tidak ada di whirlpool" };

    const arraySize = _TICK_ARRAY_SIZE();
    const spacing = parsed.tickSpacing;
    const aToB = specifiedA; // selling A moves price down, first arrays toward lower ticks
    let start = getTickArrayStartTickIndex(parsed.tickCurrentIndex, spacing);
    const starts: number[] = [];
    const delta = (aToB ? -1 : 1) * spacing * arraySize;
    for (let i = 0; i < 3; i += 1) {
      starts.push(start);
      start += delta;
    }
    const programId = decodeBase58(ORCA_WHIRLPOOL_PROGRAM);
    const whirlpoolPk = decodeBase58(opts.pool);
    const addrs = starts.map((s) => tickArrayPda(whirlpoolPk, s, programId));
    let usedFetchedTicks = false;
    let arrays: TickArrayFacade[] = starts.map((s) => ({ startTickIndex: s, ticks: Array.from({ length: arraySize }, emptyTick) }));
    try {
      const accs = (await rpcCall({
        envName: SOL_RPC_ENV,
        method: "getMultipleAccounts",
        params: [addrs, { encoding: "base64", commitment: "confirmed" }],
        priority: "high",
        timeoutMs: 10_000,
      })) as { value?: Array<unknown | null> };
      const values = accs?.value ?? [];
      arrays = starts.map((s, i) => {
        const parsedArr = parseTickArray(accountB64(values[i] ?? null), s);
        if (values[i]) usedFetchedTicks = true;
        return parsedArr;
      });
    } catch {
      // Empty (uninitialized) arrays: official SDK treats missing arrays as no tick crossings.
    }
    const quote = swapQuoteByInputToken(
      opts.amountInRaw,
      specifiedA,
      50,
      parsed.facade,
      undefined,
      arrays,
      BigInt(Math.floor(Date.now() / 1000)),
    );
    return { outRaw: quote.tokenEstOut, inRaw: quote.tokenIn, feeRaw: quote.tradeFee, usedFetchedTicks };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** For tests / sell vs buy: specified_token_a means the input mint is token A. */
export function orcaInputIsTokenA(tokenMint: string, quoteMint: string, mintA: string, mintB: string, side: "buy" | "sell"): boolean | null {
  const inMint = side === "sell" ? tokenMint : quoteMint;
  if (inMint === mintA) return true;
  if (inMint === mintB) return false;
  return null;
}
