import { HOUR_FORMAT, HOUR_SECS, HourFileError, formatHour, startOfHour, type HourFile } from "@sylox/recompute";
import type { TokenSource } from "./config.js";
import type { EventsReading, Flow } from "./events.js";
import type { HistoryReading, HourHistory } from "./history.js";
import { closesAt } from "./plan.js";

/**
 * One server is enough once an hour has been closed this long. The first
 * run comes 5 minutes after an hour closed and waits for both, so a server
 * that is down for a moment gets a second chance. A later run takes the
 * hour from the other one, so a server that stays down does not stop the
 * score.
 */
export const ONE_SERVER_AFTER_SECS = 20 * 60;

/** Either the text of the hour's file, or why there is none yet, and whether that is because two servers told different things. */
export type Combined = { ok: true; text: string; file: HourFile } | { ok: false; why: string; disagree: boolean };

const no = (why: string): Combined => ({ ok: false, why, disagree: false });
const disagree = (servers: string[], what: string): Combined => ({ ok: false, why: `${servers.join(" and ")} disagree about ${what}`, disagree: true });
const plain = (_key: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value);
const same = (a: unknown, b: unknown) => JSON.stringify(a, plain) === JSON.stringify(b, plain);

const IN_WORDS: Record<keyof HourHistory, string> = {
  first: "the hour's ledgers",
  last: "the hour's ledgers",
  lastHash: "the hour's ledgers",
  tokenReserve: "the pool",
  xlmReserve: "the pool",
  issuerFlagChanges: "the issuer's settings",
};

/** What one event server says about one hour, and everything after it that the supply depends on. */
interface HourEvents {
  prices: HourFile["price"]["readings"];
  flows: Flow[];
}

function eventsFrom(reading: EventsReading, hour: number, first: number): HourEvents {
  const start = hour * HOUR_SECS;
  // If a stamp was sent twice, the feed keeps the later one.
  const byStamp = new Map(reading.prices.map((price) => [price.stamp, price]));
  const prices = [...byStamp.values()].filter(({ stamp }) => stamp >= start && stamp <= start + HOUR_SECS).sort((a, b) => a.stamp - b.stamp);
  return { prices, flows: reading.flows.filter((flow) => flow.ledger >= first) };
}

const sum = (flows: readonly Flow[], kind: Flow["kind"]) => flows.filter((flow) => flow.kind === kind).reduce((total, flow) => total + flow.amount, 0n);

/** The token's total when the hour ended: the server's figure from later, with everything since then taken back. */
function supplyAt(last: number, total: { amount: bigint; ledger: number }, flows: readonly Flow[]): bigint {
  const since = flows.filter((flow) => flow.ledger > last && flow.ledger <= total.ledger);
  return total.amount - sum(since, "issued") + sum(since, "redeemed") + sum(since, "clawed_back");
}

/**
 * Puts one hour together from what each server said. Two servers of each
 * kind must give exactly the same answer. If they differ there is no
 * reading, because nothing here can tell which one is right. `disagreed`
 * says that this happened to the hour in an earlier run.
 */
export function combineHour(
  hour: number,
  token: TokenSource,
  histories: readonly HistoryReading[],
  events: readonly EventsReading[],
  problems: readonly string[],
  { now, disagreed }: { now: number; disagreed: boolean },
): Combined {
  const oneIsEnough = !disagreed && now >= closesAt(hour) + ONE_SERVER_AFTER_SECS;
  const withHistory = histories.flatMap((reading) => {
    const found = reading.hours.get(hour);
    return found && reading.total ? [{ server: reading.server, total: reading.total, found }] : [];
  });
  const [history, ...otherHistories] = withHistory;
  if (!history) return no(problems.join("; ") || "no history server had this hour");

  // A disagreement comes before a missing server. Otherwise nobody would note it, and a later run could believe the wrong one of the two.
  const { found } = history;
  for (const other of otherHistories) {
    const differs = (Object.keys(IN_WORDS) as (keyof HourHistory)[]).find((name) => found[name] !== other.found[name]);
    if (differs) return disagree([history.server, other.server], IN_WORDS[differs]);
  }
  if (withHistory.some(({ total }) => total.ledger < found.last)) return no("a supply figure is from before the hour closed");
  if (events.length === 0) return no(problems.join("; ") || "no event server had this hour");

  const answers = events.map((reading) => ({ server: reading.server, to: reading.to, ...eventsFrom(reading, hour, found.first) }));
  const [event, ...otherEvents] = answers as [(typeof answers)[number], ...typeof answers];
  for (const other of otherEvents) {
    if (!same(event.prices, other.prices)) return disagree([event.server, other.server], "the price");
    if (!same(event.flows, other.flows)) return disagree([event.server, other.server], "issuing and redeeming");
  }
  if (withHistory.some(({ total }) => total.ledger > event.to)) return no("a supply figure is newer than the events read");

  const supplies = withHistory.map(({ total }) => supplyAt(found.last, total, event.flows));
  if (supplies.some((supply) => supply !== supplies[0])) return disagree(withHistory.map(({ server }) => server), "the supply");

  if (!oneIsEnough && (withHistory.length < 2 || events.length < 2)) {
    const waiting = disagreed ? "two servers disagreed about it before, so one alone is not enough" : "waiting for a second server until the next run";
    return no(`${waiting}: ${problems.join("; ")}`);
  }

  const flows = event.flows.filter((flow) => flow.ledger <= found.last);
  const file: HourFile = {
    format: HOUR_FORMAT,
    network: "testnet",
    asset: token.asset,
    token: token.contract,
    hour,
    starts: startOfHour(hour),
    ledgers: { first: found.first, last: found.last, last_hash: found.lastHash },
    price: { feed: token.feed.contract, symbol: token.feed.symbol, decimals: token.feed.decimals, readings: event.prices },
    pool: { id: token.pool, token_reserve: found.tokenReserve.toString(), xlm_reserve: found.xlmReserve.toString() },
    flows: {
      issued: sum(flows, "issued").toString(),
      redeemed: sum(flows, "redeemed").toString(),
      clawed_back: sum(flows, "clawed_back").toString(),
      clawbacks: flows.filter((flow) => flow.kind === "clawed_back").length,
      freezes: flows.filter((flow) => flow.kind === "frozen").length,
      issuer_flag_changes: found.issuerFlagChanges,
    },
    supply: String(supplies[0]),
    // Sorted, so that the same hour always gives the same bytes.
    servers: { events: answers.map(({ server }) => server).sort(), history: withHistory.map(({ server }) => server).sort() },
  };
  try {
    return { ok: true, text: formatHour(file), file };
  } catch (error) {
    // For example a supply below zero. The servers agree, and still what they say cannot be true.
    if (error instanceof HourFileError) return no(error.message);
    throw error;
  }
}
