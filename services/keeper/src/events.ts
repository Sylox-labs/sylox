import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { MAX_LANDING_SECS, type PriceReading } from "@sylox/recompute";
import { ledger, ledgerInCursor, seconds, understand } from "./answers.js";
import type { Server, TokenSource } from "./config.js";
import { ServerProblem, type Http } from "./net.js";

/** One movement of the token's supply, or one holder frozen. */
export interface Flow {
  id: string;
  ledger: number;
  kind: "issued" | "redeemed" | "clawed_back" | "frozen";
  amount: bigint;
}

/** What one event server says about a stretch of ledgers. It is always the whole stretch: a server that cannot give all of it gives nothing. */
export interface EventsReading {
  server: string;
  /** The newest ledger the stretch covers. */
  to: number;
  prices: PriceReading[];
  flows: Flow[];
}

interface RawEvent {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  topic: string[];
  value: string;
}

const EVENTS_PER_PAGE = 1_000;
/** Far more than 72 hours need. It only stops a server that never gets to the end. */
const MAX_PAGES = 200;

const symbol = (name: string) => xdr.ScVal.scvSymbol(name).toXDR("base64");
const decode = (value: string): unknown => scValToNative(xdr.ScVal.fromXDR(value, "base64"));

/**
 * Every event of one contract from ledger `from` to ledger `to`. A server
 * looks through only so many ledgers for one question and then stops, with
 * no error, so the list is followed until its cursor has passed `to`.
 */
async function contractEvents(http: Http, server: Server, contract: string, topics: string[][] | null, from: number, to: number): Promise<RawEvent[]> {
  const filters = [{ type: "contract", contractIds: [contract], ...(topics ? { topics } : {}) }];
  const events = new Map<string, RawEvent>();
  let cursor: string | null = null;
  for (let pages = 0; ; pages++) {
    const place: object = cursor === null ? { startLedger: from, pagination: { limit: EVENTS_PER_PAGE } } : { pagination: { limit: EVENTS_PER_PAGE, cursor } };
    const result = await http.rpc(server, "getEvents", { filters, ...place });
    const page = understand(server, "events", () => {
      const { events: list, cursor: next, latestLedger } = result as { events: RawEvent[]; cursor: string; latestLedger: number };
      // Without its ledger an event would be in no hour, and without an id it could pass for another one.
      for (const event of list) if (ledgerInCursor(event.id) !== ledger(event.ledger)) throw new Error("two different ledgers");
      return { list, next, reached: ledgerInCursor(next), latest: ledger(latestLedger) };
    });
    if (page.latest < to) throw new ServerProblem(server, "has not reached the end of the hour yet");
    for (const event of page.list) events.set(event.id, event);
    // A full page can stop in the middle of a ledger. A page that is not full covers every ledger up to its cursor.
    const full = page.list.length >= EVENTS_PER_PAGE;
    if (page.reached > to || (page.reached === to && !full)) break;
    if (page.next === cursor || pages === MAX_PAGES) throw new ServerProblem(server, "stopped before the end of the hour");
    cursor = page.next;
  }
  return [...events.values()].filter((event) => event.ledger >= from && event.ledger <= to);
}

/** The feed sends one event per stamp, with the prices of all its assets. An asset it has no price for is left out. */
function toPrice(event: RawEvent, token: TokenSource): PriceReading | null {
  const [, name, time] = event.topic;
  // The feed's contract can also report on itself, for example when its settings change.
  if (!name || !time || decode(name) !== "update") return null;
  const { update_data: prices } = decode(event.value) as { update_data: [unknown, unknown][] };
  const price = prices.find(([asset]) => asset === token.feed.symbol)?.[1];
  if (price === undefined) return null;
  if (typeof price !== "bigint") throw new Error("not a price");
  const stamp = Number(decode(time)) / 1000;
  const landed = seconds(event.ledgerClosedAt);
  // A late price is left out here, so that the saved hour does not depend on when it was read.
  if (price < 0n || landed > stamp + MAX_LANDING_SECS) return null;
  return { stamp, price: price.toString(), landed };
}

const FLOWS: Record<string, Flow["kind"]> = { mint: "issued", burn: "redeemed", clawback: "clawed_back", set_authorized: "frozen" };

function toFlow(event: RawEvent): Flow | null {
  const kind = FLOWS[decode(event.topic[0]!) as string];
  if (!kind) throw new Error("an event that was not asked for");
  const value = decode(event.value);
  if (kind === "frozen") {
    // The event says whether the holder may use the token from now on.
    if (typeof value !== "boolean") throw new Error("not a yes or no");
    return value ? null : { id: event.id, ledger: event.ledger, kind, amount: 0n };
  }
  // The amount comes on its own, or next to a memo when the receiver uses one.
  const amount = typeof value === "bigint" ? value : (value as { amount: unknown }).amount;
  if (typeof amount !== "bigint" || amount < 0n) throw new Error("not an amount");
  return { id: event.id, ledger: event.ledger, kind, amount };
}

export async function readEvents(http: Http, server: Server, token: TokenSource, from: number, to: number): Promise<EventsReading> {
  const updates = await contractEvents(http, server, token.feed.contract, null, from, to);
  const moves = await contractEvents(http, server, token.contract, Object.keys(FLOWS).map((name) => [symbol(name), "**"]), from, to);
  const prices = understand(server, "the price", () => updates.map((event) => toPrice(event, token)).filter((price) => price !== null));
  const flows = understand(server, "the token", () => moves.map(toFlow).filter((flow) => flow !== null));
  return { server: server.name, to, prices, flows };
}
