import { readFileSync } from "node:fs";
import type { HourFile } from "../hour.js";

/**
 * Hours for the tests. The seconds in an hour and the other limits are
 * written out here and not taken from `rules.ts`, so that a rule changed by
 * mistake makes a test fail.
 */
export const HOUR = 499_604;
/** 29 December 2026 at 20:00 UTC, when that hour starts. */
export const START = 1_798_574_400;

export const TOKEN = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

/** The exact text of a real hour of testnet USDC, as the keeper saved it on 30 December 2026. */
export function realHour(hour: 499_604 | 499_605): string {
  return readFileSync(new URL(`../../fixtures/${hour}.json`, import.meta.url), "utf8");
}

/** What a test can choose about a made-up hour. */
export interface Parts {
  hour: number;
  decimals: number;
  /** One price for each stamp from the hour's start to its end, 13 in all. Null leaves that reading out. */
  prices: readonly (bigint | null)[];
  tokenReserve: bigint;
  xlmReserve: bigint;
  issued: bigint;
  redeemed: bigint;
  clawedBack: bigint;
  clawbacks: number;
  freezes: number;
  issuerFlagChanges: number;
  supply: bigint;
}

/** Prices around 1 that never repeat the one before. */
const STEADY = Array.from({ length: 13 }, (_, i) => 10_000_000n + BigInt(i % 2));

/** A made-up hour with twelve good prices, nothing issued or redeemed, and whatever the test changes. */
export function hourWith(parts: Partial<Parts> = {}): HourFile {
  const hour = parts.hour ?? HOUR;
  const start = hour * 3_600;
  return {
    format: "sylox-hour-1",
    network: "testnet",
    asset: `USDC:${ISSUER}`,
    token: TOKEN,
    hour,
    starts: `${new Date(start * 1_000).toISOString().slice(0, 19)}Z`,
    ledgers: { first: 6_510_148, last: 6_510_867, last_hash: "66".repeat(32) },
    price: {
      feed: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
      symbol: "USDC",
      decimals: parts.decimals ?? 7,
      readings: (parts.prices ?? STEADY).flatMap((price, i) => {
        const stamp = start + i * 300;
        return price === null ? [] : [{ stamp, price: price.toString(), landed: stamp + 26 }];
      }),
    },
    pool: { id: "4c".repeat(32), token_reserve: String(parts.tokenReserve ?? 0n), xlm_reserve: String(parts.xlmReserve ?? 0n) },
    flows: {
      issued: String(parts.issued ?? 0n),
      redeemed: String(parts.redeemed ?? 0n),
      clawed_back: String(parts.clawedBack ?? 0n),
      clawbacks: parts.clawbacks ?? 0,
      freezes: parts.freezes ?? 0,
      issuer_flag_changes: parts.issuerFlagChanges ?? 0,
    },
    supply: String(parts.supply ?? 1_000_000n),
    servers: { events: ["events-a", "events-b"], history: ["history-a", "history-b"] },
  };
}

/** Made-up choices that come out the same every time, so that a failing case can be run again. */
export function seeded(seed: number) {
  let state = seed;
  const share = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (least: number, most: number): number => least + Math.floor(share() * (most - least + 1));
  return {
    /** A whole number from `least` to `most`, both included. */
    int,
    chance: (of: number): boolean => share() < of,
    pick: <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!,
    /** An amount of any size up to this many digits, so that tiny and huge ones come up equally often. */
    amount: (mostDigits: number): bigint => BigInt(`0${Array.from({ length: int(0, mostDigits) }, () => int(0, 9)).join("")}`),
  };
}

export type Random = ReturnType<typeof seeded>;

/** Prices with gaps, zeros, repeats and crashes in some hours, and none of them in others. */
function randomPrices(random: Random, decimals: number): (bigint | null)[] {
  const unit = 10n ** BigInt(decimals);
  const usual = random.pick([unit, unit, unit, unit / 2n, 2n * unit, 3n * unit, 40n]);
  const trouble = random.pick([0, 0, 0.05, 0.3]);
  let last = usual;
  return Array.from({ length: 13 }, () => {
    if (random.chance(trouble)) return null;
    if (random.chance(trouble)) return last;
    if (random.chance(trouble)) last = 0n;
    else if (random.chance(0.04)) last = usual / random.pick([2n, 3n, 10n]);
    else last = usual + (usual * BigInt(random.int(-2_000, 2_000))) / 1_000_000n + BigInt(random.int(0, 30));
    return last;
  });
}

/** Any hour that could be saved: from any year, with amounts from nothing to far more than any token has. */
export function randomHour(random: Random): HourFile {
  const decimals = random.int(7, 18);
  const before = random.amount(24);
  const issued = random.amount(random.pick([0, 12, 24]));
  const redeemed = ((before + issued) * BigInt(random.pick([0, 0, 1, 250, 1_000]))) / 1_000n;
  const clawedBack = ((before + issued - redeemed) * BigInt(random.pick([0, 0, 0, 1, 500]))) / 1_000n;
  const file = hourWith({
    hour: random.int(0, 70_389_527),
    decimals,
    prices: randomPrices(random, decimals),
    tokenReserve: random.amount(24),
    xlmReserve: random.amount(24),
    issued,
    redeemed,
    clawedBack,
    clawbacks: clawedBack > 0n ? random.int(1, 9) : 0,
    freezes: random.int(0, 3),
    issuerFlagChanges: random.int(0, 3),
    supply: before + issued - redeemed - clawedBack,
  });
  for (const reading of file.price.readings) reading.landed = reading.stamp + random.int(0, 120);
  if (random.chance(0.2)) file.servers.events.pop();
  if (random.chance(0.2)) file.servers.history.pop();
  return file;
}
