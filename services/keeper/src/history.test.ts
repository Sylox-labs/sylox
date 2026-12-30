import { HOUR_SECS, type HourFile } from "@sylox/recompute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cursorBefore } from "./answers.js";
import { isStillThere, readHistory, type HistoryReading, type HourHistory } from "./history.js";
import { ServerProblem, type Http } from "./net.js";
import { NO_ANSWER, changing, connect, noFault, withFault, type Fault, type Question } from "./testing/connect.js";
import {
  HISTORY_A,
  HISTORY_B,
  ISSUER,
  TOKEN,
  assetRecord,
  hashOf,
  historyServer,
  network,
  reserves,
  steadyLedgers,
  written,
  type Effect,
  type History,
  type Ledger,
} from "./testing/fake-servers.js";

const HOUR = TOKEN.firstHour;
const START = HOUR * HOUR_SECS;
const END = START + HOUR_SECS;
const MINUTE = 60;

/** One hour of ledgers before the hour, and five minutes after it. The hour itself is 9,000,720 to 9,001,439. */
const LEDGERS = steadyLedgers(9_000_000, START - HOUR_SECS, END + 5 * MINUTE);
const FIRST = 9_000_720;
const LAST = 9_001_439;

const trade = (ledger: number, held?: { asset: string; amount: string }[], place = 1): Effect => ({ ledger, place, type: "liquidity_pool_trade", ...(held ? { reserves: held } : {}) });

function historyOf(ledgers: readonly Ledger[], change: Partial<History> = {}): History {
  return {
    ledgers,
    poolEffects: [trade(ledgers[0]!.sequence, reserves("1000.0000000", "700.0000000"))],
    issuerEffects: [],
    asset: { record: assetRecord({ authorized: "5000.0000000" }), ledger: ledgers.at(-1)!.sequence },
    ...change,
  };
}

interface Outcome extends HistoryReading {
  asked: Question[];
  /** Why there is nothing for the hour that nearly every test asks for. */
  problem: string | null;
}

async function read(has: History, hours: readonly number[] = [HOUR], fault: Fault = noFault): Promise<Outcome> {
  const { http, asked } = connect(withFault(network([HISTORY_B, historyServer(HISTORY_B, has)]), fault));
  const reading = await readHistory(http, HISTORY_B, TOKEN, hours);
  expect([...reading.hours.keys(), ...reading.missing.keys()].sort()).toEqual([...hours].sort());
  return { ...reading, asked, problem: reading.missing.get(HOUR) ?? null };
}

/** The one hour of a reading that went well. */
async function readHour(has: History, fault?: Fault): Promise<HourHistory> {
  const reading = await read(has, [HOUR], fault);
  expect(reading.problem).toBeNull();
  return reading.hours.get(HOUR)!;
}

/** Why there is nothing for the hour. */
async function problemOf(has: History, fault?: Fault): Promise<string | null> {
  const reading = await read(has, [HOUR], fault);
  expect([...reading.hours]).toEqual([]);
  return reading.problem;
}

/** A reading that stopped before the server had told anything. */
function expectNothing(reading: Outcome, problem: string): void {
  expect(reading.problem).toBe(`history-b.example ${problem}`);
  expect(reading.total).toBeNull();
  expect([...reading.hours]).toEqual([]);
}

afterEach(() => vi.useRealTimers());

const asksFor = (path: string) => (question: Question) => question.url.startsWith(HISTORY_B.url + path);
const count = (reading: Outcome, path: string) => reading.asked.filter(asksFor(path)).length;

describe("a whole reading", () => {
  it("holds what one server says about one hour", async () => {
    const reading = await read(
      historyOf(LEDGERS, {
        poolEffects: [trade(FIRST + 7, reserves("1234.5678901", "987.6543210"))],
        issuerEffects: [{ ledger: FIRST + 9, place: 3, type: "account_flags_updated" }],
        asset: { record: assetRecord({ authorized: "5000.0000001" }), ledger: 9_001_498 },
      }),
    );
    expect(reading).toMatchObject({ server: "history-b.example", total: { amount: 50_000_000_001n, ledger: 9_001_498 } });
    expect([...reading.missing]).toEqual([]);
    expect([...reading.hours]).toEqual([
      [
        HOUR,
        {
          first: FIRST,
          last: LAST,
          lastHash: hashOf(LAST),
          tokenReserve: 12_345_678_901n,
          xlmReserve: 9_876_543_210n,
          issuerFlagChanges: 1,
        },
      ],
    ]);
  });

  it("asks as little as it can when ledgers close every five seconds", async () => {
    const reading = await read(historyOf(LEDGERS));
    const questions = reading.asked.map(({ url }) => url.slice(HISTORY_B.url.length).replace(/cursor=.*/, "cursor="));
    expect(questions).toEqual([
      "/",
      `/assets?asset_code=TEST&asset_issuer=${ISSUER}`,
      "/ledgers?order=asc&limit=200&cursor=",
      "/ledgers?order=asc&limit=200&cursor=",
      `/liquidity_pools/${TOKEN.pool}/effects?order=desc&limit=50&cursor=`,
      `/accounts/${ISSUER}/effects?order=desc&limit=200&cursor=`,
    ]);
  });

  it.each([
    ["/ledgers?", "its ledgers"],
    ["/assets", "the supply"],
    ["/liquidity_pools", "the pool"],
    ["/accounts", "the issuer"],
  ])("stops when the server says that %s does not exist, even if it sends a list", async (path, what) => {
    const notFound: Fault = (question, reply) => (asksFor(path)(question) ? { ...reply, status: 404 } : reply);
    expect(await problemOf(historyOf(LEDGERS), notFound)).toBe(`history-b.example gave an answer about ${what} that could not be read`);
  });

  it("does not hide a fault of the program itself", async () => {
    const broken: Http = { get: () => Promise.reject(new RangeError("our own mistake")), rpc: () => Promise.reject(new Error("not asked")) };
    await expect(readHistory(broken, HISTORY_A, TOKEN, [HOUR])).rejects.toThrow(new RangeError("our own mistake"));
  });
});

describe("the first and the last ledger of an hour", () => {
  /** What the list itself says, found the slow way. */
  const inside = (ledgers: readonly Ledger[]) => {
    const list = ledgers.filter(({ closedAt }) => closedAt >= START && closedAt < END);
    return { first: list[0]!.sequence, last: list.at(-1)!.sequence, lastHash: hashOf(list.at(-1)!.sequence) };
  };

  // How far the ledger nearest to the full hour is from it.
  it.each([
    { every: 5, shift: 0, first: 9_000_720, last: 9_001_439 },
    { every: 5, shift: 1, first: 9_000_720, last: 9_001_439 },
    { every: 5, shift: 4, first: 9_000_720, last: 9_001_439 },
    { every: 5, shift: -1, first: 9_000_721, last: 9_001_440 },
    { every: 5, shift: -4, first: 9_000_721, last: 9_001_440 },
    { every: 10, shift: 0, first: 9_000_360, last: 9_000_719 },
    { every: 10, shift: 1, first: 9_000_360, last: 9_000_719 },
    { every: 10, shift: -1, first: 9_000_361, last: 9_000_720 },
  ])("are found when ledgers close every $every seconds, $shift seconds off the full hour", async ({ every, shift, first, last }) => {
    const ledgers = steadyLedgers(9_000_000, START - HOUR_SECS + shift, END + 5 * MINUTE + shift, every);
    expect(inside(ledgers)).toEqual({ first, last, lastHash: hashOf(last) });
    expect(await readHour(historyOf(ledgers))).toMatchObject({ first, last, lastHash: hashOf(last) });
  });

  // The first guess counts on five seconds a ledger, so here it covers only a small part of the way.
  it.each([
    { every: 1, first: 9_003_600, last: 9_007_199 },
    { every: 0.5, first: 9_007_200, last: 9_014_399 },
  ])("are found when ledgers close every $every seconds", async ({ every, first, last }) => {
    const ledgers = steadyLedgers(9_000_000, START - HOUR_SECS, END + 5 * MINUTE, every);
    expect(inside(ledgers)).toMatchObject({ first, last });
    expect(await readHour(historyOf(ledgers))).toMatchObject({ first, last });
  });

  it("puts a ledger that closes exactly on the hour into the hour that begins", async () => {
    const at = (closedAt: number) => LEDGERS.find((ledger) => ledger.closedAt === closedAt)!.sequence;
    const hour = await readHour(historyOf(LEDGERS));
    expect(hour.first).toBe(at(START));
    expect(hour.last).toBe(at(END - 5));
    expect(hour.last + 1).toBe(at(END));
  });

  it("are found when ledgers do not close evenly", async () => {
    let closedAt = START - HOUR_SECS;
    const ledgers: Ledger[] = [];
    for (let i = 0; closedAt < END + HOUR_SECS; i++) {
      ledgers.push({ sequence: 9_000_000 + i, closedAt });
      closedAt += [5, 6, 4, 5, 7, 5, 5, 9][i % 8]!;
    }
    expect(await readHour(historyOf(ledgers))).toMatchObject(inside(ledgers));
  });

  describe("when the first guess is far off", () => {
    /** The network stops for a while, and then goes on at its normal pace. */
    const stopping = (from: number, to: number) => {
      const before = steadyLedgers(9_000_000, START - HOUR_SECS, from);
      return [...before, ...steadyLedgers(9_000_000 + before.length, to, Math.max(to, END) + 5 * MINUTE)];
    };

    it("because ledgers took a little longer for three days", async () => {
      const ledgers = steadyLedgers(9_000_000, START - 25 * HOUR_SECS, END + 71 * HOUR_SECS, 6);
      const reading = await read(historyOf(ledgers));
      expect(reading.hours.get(HOUR)).toMatchObject(inside(ledgers));
      expect(count(reading, "/ledgers?")).toBeGreaterThan(2);
    });

    it.each([
      ["for two hours after it", END + MINUTE, END + 121 * MINUTE],
      ["for forty minutes inside it", START + 10 * MINUTE, START + 50 * MINUTE],
      ["for sixteen minutes around its beginning", START - 8 * MINUTE, START + 8 * MINUTE],
      ["for sixteen minutes around its end", END - 8 * MINUTE, END + 8 * MINUTE],
    ])("because no ledger closed %s", async (_name, from, to) => {
      const ledgers = stopping(from, to);
      expect(await readHour(historyOf(ledgers))).toMatchObject(inside(ledgers));
    });

    // Counting a ledger for every five seconds of the stop would jump back and forth over the edge.
    it.each([20, 100])("because no ledger closed for %i minutes around its beginning", async (minutes) => {
      const ledgers = stopping(START - (minutes / 2) * MINUTE, START + (minutes / 2) * MINUTE);
      expect(await readHour(historyOf(ledgers))).toMatchObject(inside(ledgers));
    });

    // The first guess goes much too far or not nearly far enough. A few pages have to do, because every hour needs this.
    it.each([2, 10, 60])("because the hour is a day old and ledgers close every %i seconds", async (every) => {
      const ledgers = steadyLedgers(9_000_000, START - 25 * HOUR_SECS, END + 24 * HOUR_SECS, every);
      const reading = await read(historyOf(ledgers));
      expect(reading.hours.get(HOUR)).toMatchObject(inside(ledgers));
      expect(count(reading, "/ledgers?")).toBeLessThanOrEqual(8);
    });

    // Only guessing by the time that passed would creep along the sixty hours without a ledger, about 55 pages.
    it("because no ledger closed for sixty hours, from a minute after it began", async () => {
      const ledgers = stopping(START + MINUTE, START + 60 * HOUR_SECS);
      const before = steadyLedgers(9_000_000 - 20 * 720, START - 21 * HOUR_SECS, START - HOUR_SECS - 5);
      const reading = await read(historyOf([...before, ...ledgers]));
      expect(reading.hours.get(HOUR)).toMatchObject(inside(ledgers));
      expect(count(reading, "/ledgers?")).toBeLessThanOrEqual(24);
    });

    it("is given up after 24 pages when a server gives other ledgers every time and never the right ones", async () => {
      // One ledger at a time, a little closer from one side or the other.
      let pages = 0;
      const circling: Fault = (question, reply) => {
        if (!asksFor("/ledgers?")(question)) return reply;
        const step = Math.floor(pages / 2);
        const [sequence, closedAt] = pages++ % 2 ? [FIRST + step, START + 5 * step] : [LAST + 50 - step, END + 245 - 5 * step];
        return { status: 200, body: { _embedded: { records: [{ sequence, closed_at: written(closedAt), hash: hashOf(sequence) }] } } };
      };
      const reading = await read(historyOf(LEDGERS), [HOUR], circling);
      expect(reading.problem).toBe("history-b.example does not have the ledgers around 2027-01-15T09:00:00.000Z");
      expect(count(reading, "/ledgers?")).toBe(24);
    });
  });

  it("are found soon after the network began", async () => {
    const ledgers = steadyLedgers(1, START - 5 * MINUTE, END + 5 * MINUTE);
    expect(await readHour(historyOf(ledgers))).toMatchObject({ first: 61, last: 780 });
  });

  describe("when the server is missing a ledger", () => {
    const without = (...missing: number[]) => historyOf(LEDGERS.filter(({ sequence }) => !missing.includes(sequence)));
    const MISSING_AT_START = "history-b.example does not have the ledgers around 2027-01-15T08:00:00.000Z";
    const MISSING_AT_END = "history-b.example does not have the ledgers around 2027-01-15T09:00:00.000Z";

    it.each([
      ["the first ledger of the hour", FIRST, MISSING_AT_START],
      ["the ledger before the hour", FIRST - 1, MISSING_AT_START],
      ["the last ledger of the hour", LAST, MISSING_AT_END],
      ["the first ledger after the hour", LAST + 1, MISSING_AT_END],
    ])("gives nothing without %s, because the hour could begin or end there", async (_name, missing, problem) => {
      expect(await problemOf(without(missing))).toBe(problem);
    });

    it("gives the hour when the missing ledger is not at its edge", async () => {
      expect(await readHour(without(FIRST + 1, LAST - 1))).toMatchObject({ first: FIRST, last: LAST });
    });

    it("does not ask again, because the next answer would be the same", async () => {
      const reading = await read(without(LAST));
      expect(count(reading, "/ledgers?")).toBe(1);
    });

    it("gives nothing when its history begins inside the hour, and looks only once more", async () => {
      const reading = await read(historyOf(LEDGERS.filter(({ sequence }) => sequence >= FIRST + 5)));
      expect(reading.problem).toBe(MISSING_AT_START);
      expect(count(reading, "/ledgers?")).toBe(3);
    });

    it("gives nothing when its list stops inside the hour, and looks only once more", async () => {
      const upTo = (body: any) => ({ _embedded: { records: body._embedded.records.filter(({ sequence }: any) => sequence <= LAST - 5) } });
      const reading = await read(historyOf(LEDGERS), [HOUR], changing(asksFor("/ledgers?"), upTo));
      expect(reading.problem).toBe(MISSING_AT_END);
      expect(count(reading, "/ledgers?")).toBe(2);
    });
  });

  it.each([
    ["a list without records", () => ({ _embedded: {} })],
    ["something else entirely", () => ({ status: "ok" })],
    ["nothing", () => null],
    ["a ledger without a number", (body: any) => ({ _embedded: { records: body._embedded.records.map(({ closed_at, hash }: any) => ({ closed_at, hash })) } })],
    ["a ledger without a time", (body: any) => ({ _embedded: { records: body._embedded.records.map(({ sequence, hash }: any) => ({ sequence, hash })) } })],
  ])("are not guessed from %s", async (_name, change) => {
    expect(await problemOf(historyOf(LEDGERS), changing(asksFor("/ledgers?"), change))).toBe("history-b.example gave an answer about its ledgers that could not be read");
  });

  it("are not guessed from an empty list", async () => {
    const reading = await read(historyOf(LEDGERS), [HOUR], changing(asksFor("/ledgers?"), () => ({ _embedded: { records: [] } })));
    expect(reading.problem).toBe("history-b.example does not have the ledgers around 2027-01-15T09:00:00.000Z");
    expect(count(reading, "/ledgers?")).toBe(1);
  });
});

describe("which hours a server can tell about", () => {
  it.each([
    { after: 119, problem: "history-b.example has not reached the end of the hour yet" },
    { after: 120, problem: null },
  ])("takes a server whose newest ledger closed $after seconds after the hour for: $problem", async ({ after, problem }) => {
    const ledgers = [...LEDGERS.filter(({ closedAt }) => closedAt < END + 100), { sequence: LAST + 21, closedAt: END + after }];
    const reading = await read(historyOf(ledgers));
    expect(reading.problem).toBe(problem);
    expect([...reading.hours.keys()]).toEqual(problem ? [] : [HOUR]);
  });

  it.each([
    ["the live network", "Public Global Stellar Network ; September 2015"],
    ["another test network", "Test SDF Future Network ; October 2022"],
    ["a network without a name", ""],
  ])("refuses a server on %s", async (_name, passphrase) => {
    const reading = await read(historyOf(LEDGERS, { passphrase }));
    expectNothing(reading, "is not on testnet");
    expect(reading.asked).toHaveLength(1);
  });

  it.each([
    ["does not say which network it is on", ({ network_passphrase: _, ...rest }: any) => rest, "is not on testnet"],
    ["does not name its newest ledger", ({ history_latest_ledger: _, ...rest }: any) => rest, "gave an answer about its newest ledger that could not be read"],
    ["does not say when that ledger closed", ({ history_latest_ledger_closed_at: _, ...rest }: any) => rest, "gave an answer about its newest ledger that could not be read"],
    ["says nothing", () => null, "gave an answer about its newest ledger that could not be read"],
  ])("refuses a server that %s", async (_name, change, problem) => {
    const reading = await read(historyOf(LEDGERS), [HOUR], (question, reply) => (question.url === `${HISTORY_B.url}/` ? { ...reply, body: change(reply.body) } : reply));
    expectNothing(reading, problem);
  });
});

describe("the supply", () => {
  it("is the sum of every place the token can be in", async () => {
    const record = assetRecord({ authorized: "1.0000001", maintain: "20.0000020", unauthorized: "300.0000300", claimable: "4000.0004000", pools: "50000.0050000", contracts: "600000.0600000" });
    const { total } = await read(historyOf(LEDGERS, { asset: { record, ledger: 9_001_490 } }));
    expect(total).toEqual({ amount: 6_543_210_654_321n, ledger: 9_001_490 });
  });

  it("stays exact when it is larger than a number can hold", async () => {
    const record = assetRecord({ authorized: "922337203685.4775807", contracts: "922337203685.4775807" });
    expect((await read(historyOf(LEDGERS, { asset: { record, ledger: 9_001_490 } }))).total!.amount).toBe(18_446_744_073_709_551_614n);
  });

  const drop = (name: string) => (body: any) => {
    const [{ [name]: _, ...record }] = body._embedded.records;
    return { _embedded: { records: [record] } };
  };
  const dropBalance = (name: string) => (body: any) => {
    const [{ balances, ...record }] = body._embedded.records;
    const { [name]: _, ...others } = balances;
    return { _embedded: { records: [{ ...record, balances: others }] } };
  };
  it.each([
    ["the token is not in the list", () => ({ _embedded: { records: [] } })],
    ["there are two tokens in the list", (body: any) => ({ _embedded: { records: [...body._embedded.records, ...body._embedded.records] } })],
    ["the balances are missing", drop("balances")],
    ["the balances of authorized holders are missing", dropBalance("authorized")],
    ["the balances of holders who can only sell are missing", dropBalance("authorized_to_maintain_liabilities")],
    ["the balances of frozen holders are missing", dropBalance("unauthorized")],
    ["the claimable balances are missing", drop("claimable_balances_amount")],
    ["the pools are missing", drop("liquidity_pools_amount")],
    ["the contracts are missing", drop("contracts_amount")],
  ])("is never made up when %s", async (_name, change) => {
    expectNothing(await read(historyOf(LEDGERS), [HOUR], changing(asksFor("/assets"), change)), "gave an answer about the supply that could not be read");
  });

  it.each([[null], ["0"], ["-4"], [""], ["a while ago"]])("is not used when the server puts %j where the ledger should be", async (latestLedger) => {
    const reading = await read(historyOf(LEDGERS), [HOUR], (question, reply) => (asksFor("/assets")(question) ? { ...reply, latestLedger } : reply));
    expectNothing(reading, "gave an answer about the supply that could not be read");
  });
});

describe("the pool", () => {
  const held = (token: string, xlm: string) => ({ tokenReserve: BigInt(token.replace(".", "")), xlmReserve: BigInt(xlm.replace(".", "")) });
  const withPool = (...poolEffects: Effect[]) => historyOf(LEDGERS, { poolEffects });

  it.each([
    ["the last ledger of the hour", [trade(LAST - 1, reserves("1.0000000", "2.0000000")), trade(LAST, reserves("3.0000000", "4.0000000"))], held("3.0000000", "4.0000000")],
    ["the ledger after the hour, which does not count", [trade(LAST, reserves("3.0000000", "4.0000000")), trade(LAST + 1, reserves("5.0000000", "6.0000000"))], held("3.0000000", "4.0000000")],
    ["long before the hour, when nothing happened since", [trade(FIRST - 700, reserves("7.0000000", "8.0000000"))], held("7.0000000", "8.0000000")],
    ["one ledger with several changes", [trade(LAST, reserves("1.0000000", "2.0000000"), 1), trade(LAST, reserves("3.0000000", "4.0000000"), 2)], held("3.0000000", "4.0000000")],
  ])("is read as it was after a change in %s", async (_name, effects, expected) => {
    expect(await readHour(withPool(...effects))).toMatchObject(expected);
  });

  it("does not depend on which side is named first", async () => {
    const [xlm, token] = reserves("3.0000000", "4.0000000") as [any, any];
    expect(await readHour(withPool(trade(LAST, [token, xlm])))).toMatchObject(held("3.0000000", "4.0000000"));
    expect(await readHour(withPool(trade(LAST, [xlm, token])))).toMatchObject(held("3.0000000", "4.0000000"));
  });

  it("is not mixed up with a second pool that the same trade went through", async () => {
    // As the real servers list such a trade: what it did in the second pool comes later, and so first when the newest are asked for.
    const other = [{ asset: TOKEN.asset, amount: "73473.3095397" }, { asset: `OTHER:${ISSUER}`, amount: "59.5995988" }];
    const effects = [trade(LAST, reserves("3.0000000", "4.0000000"), 1), { ...trade(LAST, other, 2), pool: "5".repeat(64) }];
    expect(await readHour(withPool(...effects))).toMatchObject(held("3.0000000", "4.0000000"));
  });

  it("is never taken from another pool, also when that is all there is", async () => {
    const others = { ...trade(LAST, reserves("3.0000000", "4.0000000")), pool: "5".repeat(64) };
    expect(await problemOf(withPool(others))).toBe("history-b.example shows no reserves for the pool");
  });

  /** The change that carries the reserves, with this many newer ones that do not. */
  const behind = (newer: number) => withPool(trade(FIRST, reserves("3.0000000", "4.0000000")), ...Array.from({ length: newer }, (_, i) => trade(FIRST + 1 + i, undefined)));

  it.each([
    { newer: 0, pages: 1 },
    { newer: 49, pages: 1 },
    { newer: 50, pages: 2 },
    { newer: 120, pages: 3 },
    { newer: 249, pages: 5 },
  ])("is found behind $newer newer changes that do not say what it held", async ({ newer, pages }) => {
    const reading = await read(behind(newer));
    expect(reading.hours.get(HOUR)).toMatchObject(held("3.0000000", "4.0000000"));
    expect(count(reading, "/liquidity_pools")).toBe(pages);
  });

  it("is given up after five pages of changes that do not say what it held", async () => {
    const reading = await read(behind(250));
    expect(reading.problem).toBe("history-b.example shows no reserves for the pool");
    expect(count(reading, "/liquidity_pools")).toBe(5);
  });

  it("has no reserves when nothing ever happened to it", async () => {
    const reading = await read(withPool());
    expect(reading.problem).toBe("history-b.example shows no reserves for the pool");
    expect(count(reading, "/liquidity_pools")).toBe(1);
  });

  it.each([
    ["the token's side is missing", [{ asset: "native", amount: "4.0000000" }]],
    ["the XLM side is missing", [{ asset: TOKEN.asset, amount: "3.0000000" }]],
    ["it is the pool of another token", [{ asset: "native", amount: "4.0000000" }, { asset: `OTHER:${ISSUER}`, amount: "3.0000000" }]],
    ["an amount is not one", [{ asset: "native", amount: "4.0000000" }, { asset: TOKEN.asset, amount: "" }]],
    ["there are no sides", []],
  ])("is never made up when %s", async (_name, sides) => {
    expect(await problemOf(withPool(trade(LAST, sides)))).toBe("history-b.example gave an answer about the pool that could not be read");
  });
});

describe("the issuer's changes to its own settings", () => {
  const FLAGS = "account_flags_updated";
  const change = (ledger: number, type = FLAGS, place = 1): Effect => ({ ledger, place, type });
  const changesIn = async (...issuerEffects: Effect[]) => (await readHour(historyOf(LEDGERS, { issuerEffects }))).issuerFlagChanges;

  it.each([
    { where: "the ledger before the hour", ledger: FIRST - 1, counted: 0 },
    { where: "the first ledger of the hour", ledger: FIRST, counted: 1 },
    { where: "the last ledger of the hour", ledger: LAST, counted: 1 },
    { where: "the first ledger after the hour", ledger: LAST + 1, counted: 0 },
  ])("count $counted when one is made in $where", async ({ ledger, counted }) => {
    expect(await changesIn(change(ledger))).toBe(counted);
  });

  it("count once each, also when one ledger has several", async () => {
    expect(await changesIn(change(FIRST - 1), change(FIRST), change(FIRST + 5), change(FIRST + 5, FLAGS, 2), change(LAST), change(LAST + 1))).toBe(4);
  });

  it("are not mixed up with other things that happen to the account", async () => {
    expect(await changesIn(change(FIRST, "account_credited"), change(FIRST + 1, "trade"), change(FIRST + 2, "account_home_domain_updated"), change(FIRST + 3))).toBe(1);
  });

  it("are none when nothing ever happened to the account", async () => {
    expect(await changesIn()).toBe(0);
  });

  /** Many payments in a row inside the hour. The ones at these places, from the newest, are changes of settings. */
  const busy = (total: number, ...places: number[]) =>
    historyOf(LEDGERS, {
      issuerEffects: Array.from({ length: total }, (_, i) => change(FIRST + Math.floor(i / 20), places.includes(total - i) ? FLAGS : "account_credited", 1 + (i % 20))),
    });

  it("are counted across pages of 200, without missing or repeating one where two pages meet", async () => {
    const reading = await read(busy(450, 1, 200, 201, 400, 401, 450));
    expect(reading.hours.get(HOUR)!.issuerFlagChanges).toBe(6);
    expect(count(reading, "/accounts")).toBe(3);
  });

  it("are looked for on the next page when a page is full and still inside the hour", async () => {
    const reading = await read(busy(200, 200));
    expect(reading.hours.get(HOUR)!.issuerFlagChanges).toBe(1);
    expect(count(reading, "/accounts")).toBe(2);
  });

  it("are not looked for any further than the hour goes", async () => {
    const older = Array.from({ length: 600 }, (_, i) => change(FIRST - 700 + i));
    const reading = await read(historyOf(LEDGERS, { issuerEffects: [...older, change(FIRST), change(FIRST + 1)] }));
    expect(reading.hours.get(HOUR)!.issuerFlagChanges).toBe(2);
    expect(count(reading, "/accounts")).toBe(1);
  });

  it("are given up when there is more history than fifty pages in one hour", async () => {
    expect(await readHour(busy(9_999, 9_999))).toMatchObject({ issuerFlagChanges: 1 });
    const reading = await read(busy(10_000));
    expect(reading.problem).toBe("history-b.example has more issuer history in one hour than can be read");
    expect(count(reading, "/accounts")).toBe(50);
  });

  it.each([
    ["a list without records", () => ({ _embedded: {} })],
    ["records without a place", () => ({ _embedded: { records: [{ type: FLAGS }] } })],
  ])("are not taken for none when the server gives %s", async (_name, answer) => {
    expect(await problemOf(historyOf(LEDGERS), changing(asksFor("/accounts"), answer))).toBe("history-b.example gave an answer about the issuer that could not be read");
  });
});

describe("several hours", () => {
  const HOURS = [HOUR + 2, HOUR + 1, HOUR];
  const LONG = steadyLedgers(9_000_000, START - HOUR_SECS, END + 2 * HOUR_SECS + 5 * MINUTE);
  const has = historyOf(LONG, {
    poolEffects: [trade(FIRST + 10, reserves("1.0000000", "10.0000000")), trade(FIRST + 730, reserves("2.0000000", "20.0000000")), trade(FIRST + 1_450, reserves("3.0000000", "30.0000000"))],
    issuerEffects: [{ ledger: FIRST + 720, place: 1, type: "account_flags_updated" }],
  });
  const hour = (n: number, issuerFlagChanges: number): HourHistory => ({
    first: FIRST + 720 * n,
    last: LAST + 720 * n,
    lastHash: hashOf(LAST + 720 * n),
    tokenReserve: BigInt(n + 1) * 10_000_000n,
    xlmReserve: BigInt(n + 1) * 100_000_000n,
    issuerFlagChanges,
  });
  const ALL: [number, HourHistory][] = [
    [HOUR + 2, hour(2, 0)],
    [HOUR + 1, hour(1, 1)],
    [HOUR, hour(0, 0)],
  ];

  it("are read newest first, and the edge between two neighbours is looked up once", async () => {
    const reading = await read(has, HOURS);
    expect([...reading.hours]).toEqual(ALL);
    expect(count(reading, "/ledgers?")).toBe(4);
  });

  it("are read when there is a gap between them", async () => {
    const reading = await read(has, [HOUR + 2, HOUR]);
    expect([...reading.hours]).toEqual([ALL[0], ALL[2]]);
    expect(count(reading, "/ledgers?")).toBe(4);
  });

  it.each([
    ["the newest", HOUR + 2],
    ["the one in the middle", HOUR + 1],
    ["the oldest", HOUR],
  ])("cost nothing but themselves when an answer about %s makes no sense", async (_name, bad) => {
    const itsPool = (question: Question) => asksFor("/liquidity_pools")(question) && question.url.endsWith(`&cursor=${cursorBefore(LAST + 720 * (bad - HOUR) + 1)}`);
    const reading = await read(has, HOURS, changing(itsPool, () => ({})));
    expect([...reading.hours]).toEqual(ALL.filter(([number]) => number !== bad));
    expect([...reading.missing]).toEqual([[bad, "history-b.example gave an answer about the pool that could not be read"]]);
    // The edges were fine, so none is looked up again.
    expect(count(reading, "/ledgers?")).toBe(4);
  });

  it("are read up to where the server has got", async () => {
    const reading = await read(has, [HOUR + 3, ...HOURS]);
    expect([...reading.hours]).toEqual(ALL);
    expect([...reading.missing]).toEqual([[HOUR + 3, "history-b.example has not reached the end of the hour yet"]]);
  });

  it.each([
    ["two hours right before it", HOURS],
    ["one hour before it with a gap between", [HOUR + 2, HOUR]],
  ])("are looked for from the edge found last, which is nearer than the newest ledger: %s", async (_name, hours) => {
    // At six seconds a ledger, the guess is 120 ledgers off after an hour, which takes one more question, and thousands off after a day.
    const ledgers = steadyLedgers(9_000_000, START - 25 * HOUR_SECS, END + 26 * HOUR_SECS, 6);
    const [all, first] = [await read(historyOf(ledgers), hours), await read(historyOf(ledgers), hours.slice(0, 1))];
    const lastBefore = (time: number) => ledgers.filter(({ closedAt }) => closedAt < time).at(-1)!.sequence;
    expect([...all.hours].map(([number, { last }]) => [number, last])).toEqual(hours.map((number) => [number, lastBefore((number + 1) * HOUR_SECS)]));
    // Both lists need two more edges than their first hour alone.
    expect(count(all, "/ledgers?") - count(first, "/ledgers?")).toBe(2 * 2);
  });

  it("are kept when the server goes down halfway, whatever it was asked last", async () => {
    const whole = (await read(has, HOURS)).asked.length;
    expect(whole).toBe(12);
    // Two questions come first, then four for the first hour and three for each one after it.
    const hoursAfter = [0, 0, 0, 0, 0, 0, 1, 1, 1, 2, 2, 2, 3];
    for (let answered = 0; answered <= whole; answered++) {
      let left = answered;
      const reading = await read(has, HOURS, (_question, reply) => (left-- > 0 ? reply : NO_ANSWER));
      expect([...reading.hours], `after ${answered} answers`).toEqual(ALL.slice(0, hoursAfter[answered]));
      expect(new Set(reading.missing.values()), `after ${answered} answers`).toEqual(new Set(answered < whole ? ["history-b.example could not be reached"] : []));
      // The question it did not answer is asked three times, and nothing after that.
      expect(reading.asked.length, `after ${answered} answers`).toBe(answered < whole ? answered + 3 : whole);
      expect(reading.total?.amount ?? null, `after ${answered} answers`).toBe(answered < 2 ? null : 50_000_000_000n);
    }
  });

  it("are kept when the server is too slow to be asked for all of them", async () => {
    const hours = [HOUR + 4, HOUR + 3, ...HOURS];
    const ledgers = steadyLedgers(9_000_000, START - HOUR_SECS, END + 4 * HOUR_SECS + 5 * MINUTE);
    vi.useFakeTimers({ toFake: ["Date"] });
    const began = Date.now();
    const reading = await read(historyOf(ledgers), hours, (_question, reply) => {
      vi.setSystemTime(Date.now() + 15_000);
      return reply;
    });
    // Three minutes are enough for twelve such answers, and three hours take that many.
    expect([...reading.hours.keys()]).toEqual(hours.slice(0, 3));
    expect([...reading.missing]).toEqual(hours.slice(3).map((number) => [number, "history-b.example was too slow, and was not asked any more"]));
    expect(Date.now() - began).toBe(180_000);
  });
});

describe("a ledger saved earlier", () => {
  const SAVED = { last: LAST, last_hash: hashOf(LAST) };
  async function stillThere(change: Partial<History> = {}, saved = SAVED, fault: Fault = noFault) {
    const { http } = connect(withFault(network([HISTORY_B, historyServer(HISTORY_B, historyOf(LEDGERS, change))]), fault));
    return isStillThere(http, HISTORY_B, { hour: HOUR, ledgers: { first: FIRST, ...saved } } as HourFile);
  }

  it("is still there when the server has the same one under its number", async () => {
    expect(await stillThere()).toBe(true);
  });

  it("is gone when another ledger has its number", async () => {
    expect(await stillThere({}, { last: LAST, last_hash: hashOf(LAST + 1) })).toBe(false);
  });

  it("is gone when the network started again and is not that far yet", async () => {
    expect(await stillThere({ ledgers: steadyLedgers(1, START, END + 5 * MINUTE) })).toBe(false);
  });

  const notFound: Fault = (question, reply) => (asksFor("/ledgers/")(question) ? { status: 404, body: { status: 404 } } : reply);

  it("cannot be judged by a server that has later ledgers and does not find this one", async () => {
    // One address can stand for several servers, and one of them can be late.
    expect(await stillThere({}, SAVED, notFound)).toBeNull();
  });

  // The hour ended at END. Only a network that started again can have a ledger from after that with a number this low.
  it.each([
    { closedAt: END - 1, sequence: LAST - 1, answer: null },
    { closedAt: END, sequence: LAST, answer: false },
    { closedAt: END, sequence: LAST + 1, answer: null },
  ])("gets the answer $answer from a server that does not find it, and whose newest ledger is $sequence, closed at $closedAt", async ({ closedAt, sequence, answer }) => {
    expect(await stillThere({ ledgers: [{ sequence, closedAt }] }, SAVED, notFound)).toBe(answer);
  });

  it("is a question that a real server with a shorter history refuses", async () => {
    await expect(stillThere({ elder: LAST + 1 })).rejects.toThrow(new ServerProblem(HISTORY_B, "answered with error 410"));
  });

  it("cannot be judged when the server gives no usable answer", async () => {
    await expect(stillThere({}, SAVED, () => NO_ANSWER)).rejects.toThrow(new ServerProblem(HISTORY_B, "could not be reached"));
    await expect(stillThere({}, SAVED, () => ({ status: 200, body: null }))).rejects.toThrow("history-b.example gave an answer about a saved ledger that could not be read");
    await expect(stillThere({}, SAVED, () => ({ status: 404, body: { status: 404 } }))).rejects.toThrow("history-b.example gave an answer about its newest ledger that could not be read");
  });

  // It says "not found" like a server of a network that started again.
  it("cannot be judged by a server that has not got that far yet", async () => {
    const behind = LEDGERS.filter(({ sequence }) => sequence <= LAST - 10);
    expect(await stillThere({ ledgers: behind })).toBeNull();
  });

  it("cannot be judged by an answer that does not say which ledger it is", async () => {
    await expect(stillThere({}, SAVED, () => ({ status: 200, body: { status: "ok" } }))).rejects.toThrow(ServerProblem);
  });
});
