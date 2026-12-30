import { Networks, StrKey, nativeToScVal, type xdr } from "@stellar/stellar-sdk";
import type { Server, TokenSource } from "../config.js";
import { isFor, type Question, type Reply, type Servers } from "./connect.js";

/**
 * A made-up testnet and the servers that tell about it. The servers follow
 * the rules of the real ones that matter here: how lists are cut into
 * pages, what a cursor means, and what is refused.
 */

const key = (fill: number) => new Uint8Array(32).fill(fill);

export const TOKEN: TokenSource = {
  folder: "test",
  asset: `TEST:${StrKey.encodeEd25519PublicKey(key(1))}`,
  contract: StrKey.encodeContract(key(2)),
  feed: { contract: StrKey.encodeContract(key(3)), symbol: "TEST", decimals: 14 },
  pool: "4".repeat(64),
  firstHour: 500_000,
};
export const ISSUER = TOKEN.asset.split(":")[1]!;

export const HISTORY_A: Server = { name: "history-a.example", url: "https://history-a.example" };
export const HISTORY_B: Server = { name: "history-b.example", url: "https://history-b.example/http/testnet" };
export const EVENTS_A: Server = { name: "events-a.example", url: "https://events-a.example" };
export const EVENTS_B: Server = { name: "events-b.example", url: "https://events-b.example" };
export const EVENTS_SPARE: Server = { name: "events-spare.example", url: "https://events-spare.example/testnet" };

/** Puts servers at their addresses. */
export function network(...places: [Server, Servers][]): Servers {
  return (question) => {
    const place = places.find(([server]) => isFor(server, question));
    if (!place) throw new Error(`No server was put at ${question.url}`);
    return place[1](question);
  };
}

export interface Ledger {
  sequence: number;
  /** Unix seconds. */
  closedAt: number;
}

export const hashOf = (sequence: number) => sequence.toString(16).padStart(64, "0");
export const written = (time: number) => new Date(time * 1_000).toISOString().replace(".000Z", "Z");

/** Ledgers that close every so many seconds, the first one at `from`. */
export function steadyLedgers(firstSequence: number, from: number, to: number, every = 5): Ledger[] {
  return Array.from({ length: Math.floor((to - from) / every) + 1 }, (_, i) => ({ sequence: firstSequence + i, closedAt: from + i * every }));
}

/** Servers number everything by ledger first, and then by its place inside the ledger. */
const numbered = (ledger: number, place: number) => (BigInt(ledger) << 32n) + BigInt(place);

/** Something that happened to an account or a pool. */
export interface Effect {
  ledger: number;
  /** From 1, and higher for a later effect of the same ledger. */
  place: number;
  type: string;
  /** What the pool held right after, for the effects that say so. */
  reserves?: { asset: string; amount: string }[];
  /** The pool that is about, if it is not the token's own. A trade through two pools is in the lists of both, with what it did in each. */
  pool?: string;
}

export interface History {
  ledgers: readonly Ledger[];
  poolEffects: readonly Effect[];
  issuerEffects: readonly Effect[];
  /** The record of the token, and the ledger it is from. */
  asset: { record: Record<string, unknown>; ledger: number };
  passphrase?: string;
  /** The oldest ledger the server keeps, if it does not have them all. */
  elder?: number;
}

/** The token's record, with all of it in one place unless told otherwise. */
export const assetRecord = (parts: Partial<Record<"authorized" | "maintain" | "unauthorized" | "claimable" | "pools" | "contracts", string>>) => ({
  balances: {
    authorized: parts.authorized ?? "0.0000000",
    authorized_to_maintain_liabilities: parts.maintain ?? "0.0000000",
    unauthorized: parts.unauthorized ?? "0.0000000",
  },
  claimable_balances_amount: parts.claimable ?? "0.0000000",
  liquidity_pools_amount: parts.pools ?? "0.0000000",
  contracts_amount: parts.contracts ?? "0.0000000",
});

export const reserves = (token: string, xlm: string) => [
  { asset: "native", amount: xlm },
  { asset: TOKEN.asset, amount: token },
];

const problem = (status: number): Reply => ({ status, body: { status } });

/** One record of a list. Its row is only written out when it is on the page, because some lists are days long. */
interface Entry {
  at: bigint;
  row: () => object;
}

function listPage(entries: readonly Entry[], query: URLSearchParams): Reply {
  const limit = Number(query.get("limit") ?? 10);
  const cursor = query.get("cursor") ?? "";
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !/^(\d+(-\d+)?)?$/.test(cursor)) return problem(400);
  const after = cursor === "" ? null : BigInt(cursor.split("-")[0]!);
  const newestFirst = query.get("order") === "desc";
  const rest = entries.filter(({ at }) => after === null || (newestFirst ? at < after : at > after));
  const page = (newestFirst ? rest.reverse() : rest).slice(0, limit);
  return { status: 200, body: { _embedded: { records: page.map(({ row }) => row()) } } };
}

const ledgerRow = ({ sequence, closedAt }: Ledger) => ({ sequence, closed_at: written(closedAt), hash: hashOf(sequence) });

const effectEntry = ({ ledger, place, type, reserves: held, pool = TOKEN.pool }: Effect): Entry => {
  const at = numbered(ledger, place);
  return { at, row: () => ({ type, paging_token: `${at}-1`, ...(held ? { liquidity_pool: { id: pool, reserves: held } } : {}) }) };
};

/** A history server, such as Horizon. */
export function historyServer(server: Server, has: History): Servers {
  const newest = has.ledgers.at(-1)!;
  const elder = has.elder ?? has.ledgers[0]!.sequence;
  const ledgers = has.ledgers.map((ledger): Entry => ({ at: numbered(ledger.sequence, 0), row: () => ledgerRow(ledger) }));
  const poolEffects = has.poolEffects.map(effectEntry);
  const issuerEffects = has.issuerEffects.map(effectEntry);
  return ({ url }) => {
    const { pathname, searchParams: query } = new URL(url.slice(server.url.length), "http://any");
    if (pathname === "/") {
      const root = { history_latest_ledger: newest.sequence, history_latest_ledger_closed_at: written(newest.closedAt) };
      return { status: 200, body: { ...root, network_passphrase: has.passphrase ?? Networks.TESTNET } };
    }
    if (pathname === "/ledgers") return listPage(ledgers, query);
    const one = /^\/ledgers\/(\d+)$/.exec(pathname);
    if (one) {
      const sequence = Number(one[1]);
      // The real ones say "gone" for what is older than their history, and "not found" for the rest.
      if (sequence < elder) return problem(410);
      const ledger = has.ledgers.find((entry) => entry.sequence === sequence);
      return ledger ? { status: 200, body: ledgerRow(ledger) } : problem(404);
    }
    if (pathname === "/assets") {
      const known = `${query.get("asset_code")}:${query.get("asset_issuer")}` === TOKEN.asset;
      return { status: 200, latestLedger: has.asset.ledger, body: { _embedded: { records: known ? [has.asset.record] : [] } } };
    }
    if (pathname === `/liquidity_pools/${TOKEN.pool}/effects`) return listPage(poolEffects, query);
    if (pathname === `/accounts/${ISSUER}/effects`) return listPage(issuerEffects, query);
    throw new Error(`The made-up history server does not know ${url}`);
  };
}

/** An event as a server lists it, down to the last byte of its values. */
export interface FakeEvent {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  topic: string[];
  value: string;
}

const encode = (value: xdr.ScVal) => value.toXDR("base64");
export const symbol = (name: string) => nativeToScVal(name, { type: "symbol" });
export const amount = (value: bigint) => nativeToScVal(value, { type: "i128" });

/** Ids are the number of the transaction inside its ledger, and then of the event inside its transaction. */
export const eventId = (ledger: number, place: number) => `${numbered(ledger, place * 4_096).toString().padStart(19, "0")}-${"0".repeat(10)}`;

export function makeEvent(contractId: string, ledger: Ledger, place: number, topic: xdr.ScVal[], value: xdr.ScVal): FakeEvent {
  return { id: eventId(ledger.sequence, place), ledger: ledger.sequence, ledgerClosedAt: written(ledger.closedAt), contractId, topic: topic.map(encode), value: encode(value) };
}

/** What the feed sends every five minutes. `stamp` is in unix seconds, and the event has it in milliseconds. */
export function priceUpdate(ledger: Ledger, stamp: number, prices: [string, bigint][], place = 1): FakeEvent {
  const list = prices.map(([asset, price]) => [symbol(asset), amount(price)]);
  const value = nativeToScVal({ update_data: list }, { type: { update_data: ["symbol", undefined] } });
  return makeEvent(TOKEN.feed.contract, ledger, place, [symbol("REFLECTOR"), symbol("update"), nativeToScVal(stamp * 1_000, { type: "u64" })], value);
}

/** What the token's contract says when somebody gets, gives back or loses some of it, or is frozen. */
export function tokenEvent(name: "mint" | "burn" | "clawback" | "set_authorized", ledger: Ledger, place: number, value: xdr.ScVal): FakeEvent {
  const holder = nativeToScVal(StrKey.encodeEd25519PublicKey(key(9)), { type: "address" });
  return makeEvent(TOKEN.contract, ledger, place, [symbol(name), holder, nativeToScVal(TOKEN.asset, { type: "string" })], value);
}

export interface EventHistory {
  /** In the order they happened. */
  events: readonly FakeEvent[];
  oldest: number;
  latest: number;
  /** A real server looks through 10,000 ledgers for one question and then stops. */
  ledgersPerQuestion?: number;
}

interface EventQuestion {
  startLedger?: number;
  filters: { type: string; contractIds: string[]; topics?: string[][] }[];
  pagination: { limit: number; cursor?: string };
}

/** `*` stands for one topic, and `**` at the end for any number of them. */
function topicsFit(pattern: string[], topic: string[]): boolean {
  const open = pattern.at(-1) === "**";
  const parts = open ? pattern.slice(0, -1) : pattern;
  return (open ? topic.length >= parts.length : topic.length === parts.length) && parts.every((part, i) => part === "*" || part === topic[i]);
}

export const rpcResult = (result: unknown): Reply => ({ status: 200, body: { jsonrpc: "2.0", id: 1, result } });
export const rpcError = (message: string): Reply => ({ status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: -32_600, message } } });

/** An event server, such as Stellar's own RPC. */
export function eventServer({ events, oldest, latest, ledgersPerQuestion = 10_000 }: EventHistory): Servers {
  return ({ rpc }: Question) => {
    if (rpc?.method !== "getEvents") throw new Error(`The made-up event server does not know ${rpc?.method}`);
    const { startLedger, filters, pagination } = rpc.params as unknown as EventQuestion;
    const { limit, cursor } = pagination;
    if ((startLedger === undefined) === (cursor === undefined)) return rpcError("ledger ranges and cursor cannot both be set");
    if (limit > 10_000) return rpcError("limit must not exceed 10000");
    const start = startLedger ?? Number(BigInt(cursor!.split("-")[0]!) >> 32n);
    if (start < oldest || start > latest) return rpcError(`startLedger must be within the ledger range: ${oldest} - ${latest}`);
    const end = Math.min(start + ledgersPerQuestion - 1, latest);
    const wanted = (event: FakeEvent) =>
      filters.some(({ contractIds, topics }) => contractIds.includes(event.contractId) && (!topics || topics.some((pattern) => topicsFit(pattern, event.topic))));
    const found = events.filter((event) => event.ledger >= start && event.ledger <= end && (cursor === undefined || event.id > cursor) && wanted(event)).slice(0, limit);
    // A full page ends at its last event, and any other at the end of the ledgers looked through.
    const endOfSearch = `${(numbered(end + 1, 0) - 1n).toString().padStart(19, "0")}-4294967295`;
    return rpcResult({ events: found, cursor: found.length === limit ? found.at(-1)!.id : endOfSearch, latestLedger: latest });
  };
}
