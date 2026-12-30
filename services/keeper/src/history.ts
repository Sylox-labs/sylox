import { Networks as Passphrases } from "@stellar/stellar-sdk";
import { HOUR_SECS, MAX_LANDING_SECS, type HourFile } from "@sylox/recompute";
import { cursorBefore, ledger, ledgerInCursor, seconds, understand, units } from "./answers.js";
import type { Server, TokenSource } from "./config.js";
import { ServerDown, ServerProblem, type Answer, type Http } from "./net.js";
import { closesAt } from "./plan.js";

/** What one history server says about one closed hour. */
export interface HourHistory {
  first: number;
  last: number;
  lastHash: string;
  /** What the pool held after the hour's last ledger. */
  tokenReserve: bigint;
  xlmReserve: bigint;
  issuerFlagChanges: number;
}

export interface HistoryReading {
  server: string;
  /** All of the token when the server was asked, and the ledger that figure is from. */
  total: { amount: bigint; ledger: number } | null;
  hours: Map<number, HourHistory>;
  /** Why each of the other hours is missing. */
  missing: Map<number, string>;
}

type Row = Record<string, unknown>;

function records(answer: Answer): Row[] {
  const list = (answer.body as { _embedded?: { records?: unknown } } | null)?._embedded?.records;
  if (!answer.found || !Array.isArray(list)) throw new Error("no list of records");
  return list as Row[];
}

interface Moment {
  ledger: number;
  closedAt: number;
}

async function newestLedger(http: Http, server: Server): Promise<Moment> {
  const { found, body } = await http.get(server, "/");
  return understand(server, "its newest ledger", () => {
    if (!found) throw new Error("nothing there");
    const root = body as Row;
    if (root.network_passphrase !== Passphrases.TESTNET) throw new ServerProblem(server, "is not on testnet");
    return { ledger: ledger(root.history_latest_ledger), closedAt: seconds(root.history_latest_ledger_closed_at) };
  });
}

/** The first ledger that closed at or after `time`, and the hash of the one before it. */
interface Boundary extends Moment {
  time: number;
  hashBefore: string;
}

const LEDGERS_PER_PAGE = 200;
/** What ledgers normally take. It is only used for the first guess. */
const SECS_PER_LEDGER = 5;
/** Every page brings the search closer, so this only ends one with a server that makes no sense. */
const MAX_PAGES_PER_SEARCH = 24;

async function ledgersAround(http: Http, server: Server, middle: number) {
  const start = Math.max(2, middle - LEDGERS_PER_PAGE / 2);
  // A list starts after its cursor, and a ledger's own cursor is the one before its records.
  const answer = await http.get(server, `/ledgers?order=asc&limit=${LEDGERS_PER_PAGE}&cursor=${cursorBefore(start - 1)}`);
  return understand(server, "its ledgers", () =>
    records(answer).map((row) => ({ ledger: ledger(row.sequence), closedAt: seconds(row.closed_at), hash: String(row.hash) })),
  );
}

/**
 * Finds the boundary at `time`, starting from a ledger that closed later.
 * The first page nearly always holds it. When ledgers were slower or
 * faster than usual, or stopped for a while, the search closes in from
 * both sides.
 */
async function findBoundary(http: Http, server: Server, time: number, later: Moment): Promise<Boundary> {
  let high = later;
  let low: Moment | null = null;
  let guess = later.ledger - Math.round((later.closedAt - time) / SECS_PER_LEDGER);
  for (let pages = 1; pages <= MAX_PAGES_PER_SEARCH; pages++) {
    const page = await ledgersAround(http, server, guess);
    const i = page.findIndex((row) => row.closedAt >= time);
    const found = page[i];
    const before = page[i - 1];
    if (found && before) {
      if (before.ledger !== found.ledger - 1) break;
      return { time, ledger: found.ledger, closedAt: found.closedAt, hashBefore: before.hash };
    }
    // The whole page lies on one side, and its nearest ledger is the new edge. Without a nearer one the server lacks the rest.
    const edge = found ?? page.at(-1);
    if (!edge || (found ? edge.ledger >= high.ledger : low !== null && edge.ledger <= low.ledger)) break;
    if (found) high = edge;
    else low = edge;

    if (low) {
      // Where the time should be if the ledgers in between came evenly. Every other page goes to the middle, in case they did not.
      const share: number = pages % 2 ? (time - low.closedAt) / (high.closedAt - low.closedAt) : 1 / 2;
      guess = low.ledger + Math.round((high.ledger - low.ledger) * share);
    } else {
      // The pace so far. No two ledgers close in the same second.
      const pace = Math.max(1, (later.closedAt - high.closedAt) / (later.ledger - high.ledger));
      guess = high.ledger - Math.ceil((high.closedAt - time) / pace);
    }
  }
  throw new ServerProblem(server, `does not have the ledgers around ${new Date(time * 1000).toISOString()}`);
}

async function supplyNow(http: Http, server: Server, token: TokenSource): Promise<{ amount: bigint; ledger: number }> {
  const [code, issuer] = token.asset.split(":");
  const answer = await http.get(server, `/assets?asset_code=${code}&asset_issuer=${issuer}`);
  return understand(server, "the supply", () => {
    const [row, ...others] = records(answer);
    if (!row || others.length > 0) throw new Error("not exactly one token");
    const holders = row.balances as Row;
    const parts = [
      holders.authorized,
      holders.authorized_to_maintain_liabilities,
      holders.unauthorized,
      row.claimable_balances_amount,
      row.liquidity_pools_amount,
      row.contracts_amount,
    ];
    return { amount: parts.map(units).reduce((sum, part) => sum + part, 0n), ledger: ledger(answer.latestLedger) };
  });
}

async function poolAfter(http: Http, server: Server, token: TokenSource, last: number) {
  let cursor = cursorBefore(last + 1);
  for (let page = 0; page < 5; page++) {
    const answer = await http.get(server, `/liquidity_pools/${token.pool}/effects?order=desc&limit=50&cursor=${cursor}`);
    const effects = understand(server, "the pool", () => records(answer));
    // A trade through two pools is listed with what it did in both, and some effects carry no reserves. Take the newest one with ours.
    const state = effects.map((effect) => effect.liquidity_pool as Row | undefined).find((pool) => pool?.id === token.pool);
    if (state) {
      return understand(server, "the pool", () => {
        const amountOf = (asset: string) => units((state.reserves as Row[]).find((reserve) => reserve.asset === asset)?.amount);
        return { tokenReserve: amountOf(token.asset), xlmReserve: amountOf("native") };
      });
    }
    const oldest = effects.at(-1)?.paging_token;
    if (!oldest) break;
    cursor = String(oldest);
  }
  throw new ServerProblem(server, "shows no reserves for the pool");
}

const EFFECTS_PER_PAGE = 200;

/** Counts the changes the issuer made to its own account's settings, such as switching on the right to freeze holders. */
async function issuerFlagChanges(http: Http, server: Server, token: TokenSource, first: number, last: number): Promise<number> {
  const issuer = token.asset.split(":")[1];
  let changes = 0;
  let cursor = cursorBefore(last + 1);
  for (let page = 0; page < 50; page++) {
    const answer = await http.get(server, `/accounts/${issuer}/effects?order=desc&limit=${EFFECTS_PER_PAGE}&cursor=${cursor}`);
    const effects = understand(server, "the issuer", () =>
      records(answer).map((row) => ({ type: row.type, cursor: String(row.paging_token), ledger: ledgerInCursor(row.paging_token) })),
    );
    changes += effects.filter((effect) => effect.type === "account_flags_updated" && effect.ledger >= first).length;
    const oldest = effects.at(-1);
    if (!oldest || oldest.ledger < first || effects.length < EFFECTS_PER_PAGE) return changes;
    cursor = oldest.cursor;
  }
  throw new ServerProblem(server, "has more issuer history in one hour than can be read");
}

/**
 * Reads the given closed hours, newest first, from one server. An answer
 * that makes no sense costs only the hour it is about. A server that goes
 * down is not asked for the rest, and the hours it gave before are kept.
 */
export async function readHistory(http: Http, server: Server, token: TokenSource, hours: readonly number[]): Promise<HistoryReading> {
  const reading: HistoryReading = { server: server.name, total: null, hours: new Map(), missing: new Map() };
  try {
    const newest = await newestLedger(http, server);
    reading.total = await supplyNow(http, server, token);
    let known: Boundary | null = null;
    for (const hour of hours) {
      try {
        const endsAt = closesAt(hour);
        if (newest.closedAt < endsAt + MAX_LANDING_SECS) throw new ServerProblem(server, "has not reached the end of the hour yet");
        const end: Boundary = known?.time === endsAt ? known : await findBoundary(http, server, endsAt, known ?? newest);
        const start = await findBoundary(http, server, hour * HOUR_SECS, end);
        known = start;
        const last = end.ledger - 1;
        const pool = await poolAfter(http, server, token, last);
        const changes = await issuerFlagChanges(http, server, token, start.ledger, last);
        reading.hours.set(hour, { first: start.ledger, last, lastHash: end.hashBefore, ...pool, issuerFlagChanges: changes });
      } catch (error) {
        if (!(error instanceof ServerProblem) || error instanceof ServerDown) throw error;
        reading.missing.set(hour, error.message);
      }
    }
  } catch (error) {
    if (!(error instanceof ServerProblem)) throw error;
    for (const hour of hours) if (!reading.hours.has(hour) && !reading.missing.has(hour)) reading.missing.set(hour, error.message);
  }
  return reading;
}

/**
 * Whether an hour saved earlier is still part of the network's history.
 * False means testnet was wiped and started again. Null means that this
 * server cannot tell.
 */
export async function isStillThere(http: Http, server: Server, saved: HourFile): Promise<boolean | null> {
  const { last, last_hash } = saved.ledgers;
  const answer = await http.get(server, `/ledgers/${last}`);
  if (answer.found) {
    return understand(server, "a saved ledger", () => {
      const { hash } = answer.body as Row;
      if (typeof hash !== "string") throw new Error("no hash");
      return hash === last_hash;
    });
  }
  // The server may only be behind. But a ledger that closed after the hour and has a lower number is from a network that started again.
  const newest = await newestLedger(http, server);
  return newest.closedAt >= closesAt(saved.hour) && newest.ledger <= last ? false : null;
}

/** What to say when `wasWiped` is true. */
export const WIPED = "Testnet was wiped and started again. What to do now is in services/keeper/README.md.";

/** Testnet is wiped a few times a year. Every number from before is then about something that no longer exists. */
export async function wasWiped(http: Http, servers: readonly Server[], saved: HourFile): Promise<boolean> {
  const answers = await Promise.all(
    servers.map((server) =>
      isStillThere(http, server, saved).catch((error: unknown) => {
        if (error instanceof ServerProblem) return null;
        throw error;
      }),
    ),
  );
  return answers.includes(false) && !answers.includes(true);
}
