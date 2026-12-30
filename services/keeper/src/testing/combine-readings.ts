import { HOUR_SECS, READING_SECS, type PriceReading } from "@sylox/recompute";
import type { TokenSource } from "../config.js";
import type { EventsReading, Flow } from "../events.js";
import type { HistoryReading, HourHistory } from "../history.js";

/**
 * What the servers say about one hour, built by hand. Everything here
 * agrees, so that a test only has to change the one thing it is about.
 */

/** 30 December 2026, from 01:00 to 02:00 UTC. */
export const HOUR = 499_609;
export const STARTS_AT = HOUR * HOUR_SECS;
export const CLOSES_AT = STARTS_AT + HOUR_SECS;
export const FIRST = 6_513_748;
export const LAST = 6_514_467;
/** The newest ledger a history server knew when it was asked, a few minutes later. */
export const NEWEST = LAST + 60;
export const LAST_HASH = "a9ac10c3eecba9354a36dcb1d1c23343852e9913cfb94cdf9058b424fc90051a";
export const TOTAL = 3_998_517_174_515_761n;

export const TOKEN: TokenSource = {
  folder: "usdc",
  asset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  contract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  feed: { contract: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63", symbol: "USDC", decimals: 14 },
  pool: "4cd1f6defba237eecbc5fefe259f89ebc4b5edd49116beb5536c4034fc48d63f",
  firstHour: 499_491,
};

/** The price for the five minutes that end at `stamp`. No two stamps have the same price. */
export function price(stamp: number, changes: Partial<PriceReading> = {}): PriceReading {
  return { stamp, price: String(99_980_000_000_000 + stamp / READING_SECS), landed: stamp + 27, ...changes };
}

/** All 13 readings an hour's file can hold: the one at its start, which belongs to the hour before, and its own twelve. */
export function pricesOf(hour: number): PriceReading[] {
  return Array.from({ length: 13 }, (_, i) => price(hour * HOUR_SECS + i * READING_SECS));
}

export function flow(kind: Flow["kind"], ledger: number, amount = 0n, id = `${ledger}-${kind}`): Flow {
  return { id, ledger, kind, amount };
}

export function hourHistory(changes: Partial<HourHistory> = {}): HourHistory {
  return {
    first: FIRST,
    last: LAST,
    lastHash: LAST_HASH,
    tokenReserve: 1_447_188_156_595_533n,
    xlmReserve: 1_027_808_662_453_221n,
    issuerFlagChanges: 0,
    ...changes,
  };
}

/** A history server that read the hour. `total` is the token's supply when it was asked, and the ledger that is from. */
export function history(server: string, changes: Partial<HourHistory> = {}, total: HistoryReading["total"] = { amount: TOTAL, ledger: NEWEST }): HistoryReading {
  return { server, total, hours: new Map([[HOUR, hourHistory(changes)]]), missing: new Map() };
}

/** A history server that gave nothing. */
export function silentHistory(server: string): HistoryReading {
  return { server, total: null, hours: new Map(), missing: new Map([[HOUR, `${server} could not be reached`]]) };
}

export function events(server: string, changes: Partial<EventsReading> = {}): EventsReading {
  return { server, to: NEWEST, prices: pricesOf(HOUR), flows: [], ...changes };
}
