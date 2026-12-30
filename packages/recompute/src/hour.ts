import { HOUR_SECS, MAX_LANDING_SECS, READING_SECS } from "./rules.js";

/**
 * Goes up when a rule in rules.ts or signals.ts changes. The numbers of an
 * hour that was posted before must still follow from its file, so the old
 * rules then stay for the old format.
 */
export const HOUR_FORMAT = "sylox-hour-1";

/** One price from the feed. Times are unix seconds. */
export interface PriceReading {
  /** The end of the five minutes this price covers. */
  stamp: number;
  /** The price as the feed gave it, a whole number with `decimals` decimals. */
  price: string;
  /** When the ledger holding it closed. */
  landed: number;
}

/**
 * One closed hour of raw readings for one token: what the public servers
 * said, before any rule is applied. The hour's posted numbers follow from
 * this file alone, apart from the change in supply, which the contract
 * measures against the hour before (see `signalsFor`).
 *
 * Token amounts are whole numbers in the token's smallest unit, written as
 * text so that no digit is lost.
 */
export interface HourFile {
  format: typeof HOUR_FORMAT;
  network: "testnet";
  /** The classic asset, `CODE:ISSUER`. */
  asset: string;
  /** The same token's contract. */
  token: string;
  /** The contract's hour number: hours since 1970. */
  hour: number;
  /** The same hour for people. */
  starts: string;
  ledgers: {
    first: number;
    last: number;
    /** Shows later that these ledgers are still the same ones. Testnet is wiped a few times a year. */
    last_hash: string;
  };
  price: {
    /** The feed's contract. */
    feed: string;
    symbol: string;
    decimals: number;
    /** Oldest first. A stamp ends its five minutes, so one at the hour's own start belongs to the hour before: it is kept to show whether the price moved. */
    readings: PriceReading[];
  };
  pool: {
    id: string;
    /** What the pool held after the hour's last ledger. */
    token_reserve: string;
    xlm_reserve: string;
  };
  flows: {
    issued: string;
    redeemed: string;
    clawed_back: string;
    clawbacks: number;
    /** How many times a holder's right to use the token was taken away. */
    freezes: number;
    /** How many times the issuer changed its own account's settings for the token. */
    issuer_flag_changes: number;
  };
  /** Horizon's total for the token after the hour's last ledger. It leaves out contract balances whose storage time has run out. */
  supply: string;
  /** The servers that gave exactly these readings. One name means the other server did not answer. */
  servers: { events: string[]; history: string[] };
}

/** Thrown when a text is not a saved hour, or not in its one exact form. */
export class HourFileError extends Error {
  constructor(where: string, problem: string) {
    super(`Not a valid saved hour: ${where} ${problem}.`);
    this.name = "HourFileError";
  }
}

const TOKEN_CONTRACT = /^C[A-Z2-7]{55}$/;
const CLASSIC_ASSET = /^[A-Za-z0-9]{1,12}:G[A-Z2-7]{55}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const WHOLE_NUMBER = /^(0|[1-9][0-9]*)$/;
const FEED_SYMBOL = /^[A-Za-z0-9_]{1,32}$/;
const SERVER_NAME = /^[a-z0-9.-]+(:[0-9]+)?$/;
/** The end of the year 9999, the last one a date can be written for. */
const LAST_HOUR = 70_389_527;

type Fields = Record<string, unknown>;

function fields(value: unknown, where: string, names: readonly string[]): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HourFileError(where, "is not an object");
  const found = Object.keys(value);
  const missing = names.filter((name) => !found.includes(name));
  if (missing.length > 0) throw new HourFileError(where, `is missing ${missing.join(", ")}`);
  const unknown = found.filter((name) => !names.includes(name));
  if (unknown.length > 0) throw new HourFileError(where, `has unknown fields: ${unknown.join(", ")}`);
  return value as Fields;
}

/** Every text has a shape. That also catches a damaged byte, which would otherwise read as just another letter. */
function text(value: unknown, where: string, shape: RegExp): string {
  if (typeof value !== "string" || value === "") throw new HourFileError(where, "is not a text");
  if (!shape.test(value)) throw new HourFileError(where, "is not written the expected way");
  return value;
}

/** A count, a time or a ledger number. */
function count(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new HourFileError(where, "is not a whole number of 0 or more");
  }
  return value;
}

function amount(value: unknown, where: string): string {
  return text(value, where, WHOLE_NUMBER);
}

function names(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new HourFileError(where, "is not a list with at least one name");
  const list = value.map((name, i) => text(name, `${where}[${i}]`, SERVER_NAME));
  if (new Set(list).size !== list.length) throw new HourFileError(where, "names a server twice");
  return list;
}

function readings(value: unknown, hour: number): PriceReading[] {
  const where = "price.readings";
  if (!Array.isArray(value)) throw new HourFileError(where, "is not a list");
  const start = hour * HOUR_SECS;
  const list = value.map((entry, i): PriceReading => {
    const at = `${where}[${i}]`;
    const f = fields(entry, at, ["stamp", "price", "landed"]);
    const reading = {
      stamp: count(f.stamp, `${at}.stamp`),
      price: amount(f.price, `${at}.price`),
      landed: count(f.landed, `${at}.landed`),
    };
    if (reading.stamp < start || reading.stamp > start + HOUR_SECS || reading.stamp % READING_SECS !== 0) {
      throw new HourFileError(`${at}.stamp`, "is not one of this hour's times");
    }
    if (reading.landed < reading.stamp || reading.landed > reading.stamp + MAX_LANDING_SECS) {
      throw new HourFileError(`${at}.landed`, `is not within ${MAX_LANDING_SECS} seconds of its stamp`);
    }
    return reading;
  });
  if (list.some((reading, i) => i > 0 && reading.stamp <= list[i - 1]!.stamp)) throw new HourFileError(where, "is not in time order");
  return list;
}

export function startOfHour(hour: number): string {
  return new Date(hour * HOUR_SECS * 1000).toISOString().replace(".000Z", "Z");
}

/** Checks a value field by field and returns it with its fields in the one fixed order. */
function checkHour(value: unknown): HourFile {
  const f = fields(value, "the file", [
    "format", "network", "asset", "token", "hour", "starts", "ledgers", "price", "pool", "flows", "supply", "servers",
  ]);
  if (f.format !== HOUR_FORMAT) throw new HourFileError("format", `is not ${HOUR_FORMAT}`);
  if (f.network !== "testnet") throw new HourFileError("network", "is not testnet");
  const hour = count(f.hour, "hour");
  if (hour > LAST_HOUR) throw new HourFileError("hour", "is too far away to be a time");
  if (f.starts !== startOfHour(hour)) throw new HourFileError("starts", "is not the start of this hour");

  const l = fields(f.ledgers, "ledgers", ["first", "last", "last_hash"]);
  const ledgers = {
    first: count(l.first, "ledgers.first"),
    last: count(l.last, "ledgers.last"),
    last_hash: text(l.last_hash, "ledgers.last_hash", HEX_64),
  };
  if (ledgers.first > ledgers.last) throw new HourFileError("ledgers", "end before they begin");

  const p = fields(f.price, "price", ["feed", "symbol", "decimals", "readings"]);
  const decimals = count(p.decimals, "price.decimals");
  if (decimals < 7 || decimals > 18) throw new HourFileError("price.decimals", "is not between 7 and 18");

  const pool = fields(f.pool, "pool", ["id", "token_reserve", "xlm_reserve"]);
  const flows = fields(f.flows, "flows", ["issued", "redeemed", "clawed_back", "clawbacks", "freezes", "issuer_flag_changes"]);
  const servers = fields(f.servers, "servers", ["events", "history"]);

  return {
    format: HOUR_FORMAT,
    network: "testnet",
    asset: text(f.asset, "asset", CLASSIC_ASSET),
    token: text(f.token, "token", TOKEN_CONTRACT),
    hour,
    starts: startOfHour(hour),
    ledgers,
    price: {
      feed: text(p.feed, "price.feed", TOKEN_CONTRACT),
      symbol: text(p.symbol, "price.symbol", FEED_SYMBOL),
      decimals,
      readings: readings(p.readings, hour),
    },
    pool: {
      id: text(pool.id, "pool.id", HEX_64),
      token_reserve: amount(pool.token_reserve, "pool.token_reserve"),
      xlm_reserve: amount(pool.xlm_reserve, "pool.xlm_reserve"),
    },
    flows: {
      issued: amount(flows.issued, "flows.issued"),
      redeemed: amount(flows.redeemed, "flows.redeemed"),
      clawed_back: amount(flows.clawed_back, "flows.clawed_back"),
      clawbacks: count(flows.clawbacks, "flows.clawbacks"),
      freezes: count(flows.freezes, "flows.freezes"),
      issuer_flag_changes: count(flows.issuer_flag_changes, "flows.issuer_flag_changes"),
    },
    supply: amount(f.supply, "supply"),
    servers: { events: names(servers.events, "servers.events"), history: names(servers.history, "servers.history") },
  };
}

/** The one exact text of a saved hour. Its fingerprint goes on the ledger, so the same hour must always give the same bytes. */
export function formatHour(hour: HourFile): string {
  return `${JSON.stringify(checkHour(hour), null, 2)}\n`;
}

/** Reads a saved hour. Refuses anything that is not exactly what `formatHour` writes, down to the last byte. */
export function parseHour(file: string): HourFile {
  let value: unknown;
  try {
    value = JSON.parse(file);
  } catch {
    throw new HourFileError("the file", "is not JSON");
  }
  const hour = checkHour(value);
  if (formatHour(hour) !== file) throw new HourFileError("the file", "is not laid out the exact way it was saved");
  return hour;
}
