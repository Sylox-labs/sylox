import { formatHour, parseHour, signalsFor, type HourFile, type PriceReading } from "@sylox/recompute";
import { describe, expect, it } from "vitest";
import { ONE_SERVER_AFTER_SECS, combineHour } from "./combine.js";
import type { EventsReading, Flow } from "./events.js";
import type { HistoryReading, HourHistory } from "./history.js";
import {
  CLOSES_AT,
  FIRST,
  HOUR,
  LAST,
  LAST_HASH,
  NEWEST,
  STARTS_AT,
  TOKEN,
  TOTAL,
  events,
  flow,
  history,
  hourHistory,
  price,
  pricesOf,
  silentHistory,
} from "./testing/combine-readings.js";

const H1 = "horizon-testnet.stellar.org";
const H2 = "rpc.ankr.com";
const E1 = "soroban-testnet.stellar.org";
const E2 = "soroban-rpc.testnet.stellar.gateway.fm";
const E3 = "rpc.ankr.com";

/** The first run after the hour closed. Two servers of each kind are still wanted then. */
const FIVE_PAST = CLOSES_AT + 300;

interface Said {
  hour?: number;
  histories?: HistoryReading[];
  events?: EventsReading[];
  problems?: string[];
  now?: number;
  disagreed?: boolean;
}

const bothHistories = (changes: Partial<HourHistory> = {}, total?: HistoryReading["total"]) => [history(H1, changes, total), history(H2, changes, total)];
const bothEvents = (changes: Partial<EventsReading> = {}) => [events(E1, changes), events(E2, changes)];

const combine = (said: Said = {}) =>
  combineHour(said.hour ?? HOUR, TOKEN, said.histories ?? bothHistories(), said.events ?? bothEvents(), said.problems ?? [], { now: said.now ?? FIVE_PAST, disagreed: said.disagreed ?? false });

function fileOf(said: Said = {}): HourFile {
  const result = combine(said);
  if (!result.ok) throw new Error(`there is no file: ${result.why}`);
  return result.file;
}

const no = (why: string) => ({ ok: false, why, disagree: false });
const theyDisagree = (why: string) => ({ ok: false, why, disagree: true });

/** Something of every kind in the hour, on its edges, and around it. Every sum and count is a different one. */
const BUSY: Flow[] = [
  flow("issued", FIRST - 1, 5_000_000n),
  flow("redeemed", FIRST - 1, 6_000_000n),
  flow("clawed_back", FIRST - 1, 7_000_000n),
  flow("frozen", FIRST - 1),
  flow("issued", FIRST, 1_000n),
  flow("redeemed", FIRST, 300n),
  flow("clawed_back", FIRST, 40n),
  flow("frozen", FIRST),
  flow("frozen", FIRST + 1),
  flow("issued", LAST, 11n),
  flow("redeemed", LAST, 5n),
  flow("clawed_back", LAST, 2n),
  flow("frozen", LAST),
  flow("issued", LAST + 1, 70_000n),
  flow("redeemed", LAST + 1, 8_000n),
  flow("clawed_back", LAST + 1, 900n),
  flow("frozen", LAST + 1),
];

describe("an hour on which all servers agree", () => {
  const said: Said = { histories: bothHistories({ issuerFlagChanges: 4 }), events: bothEvents({ flows: BUSY }) };

  it("puts every reading in its own place", () => {
    expect(fileOf(said)).toEqual({
      format: "sylox-hour-1",
      network: "testnet",
      asset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
      token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      hour: 499_609,
      starts: "2026-12-30T01:00:00Z",
      ledgers: { first: 6_513_748, last: 6_514_467, last_hash: LAST_HASH },
      price: {
        feed: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
        symbol: "USDC",
        decimals: 14,
        readings: pricesOf(HOUR),
      },
      pool: {
        id: "4cd1f6defba237eecbc5fefe259f89ebc4b5edd49116beb5536c4034fc48d63f",
        token_reserve: "1447188156595533",
        xlm_reserve: "1027808662453221",
      },
      flows: { issued: "1011", redeemed: "305", clawed_back: "42", clawbacks: 2, freezes: 3, issuer_flag_changes: 4 },
      // The total from later, less the 70000 issued since, and with the 8000 and the 900 put back.
      supply: String(3_998_517_174_515_761n - 70_000n + 8_000n + 900n),
      servers: { events: [E2, E1], history: [H1, H2] },
    });
  });

  it("gives the text to save, which reads back as the same file", () => {
    const result = combine(said);
    expect(result).toEqual({ ok: true, text: formatHour(fileOf(said)), file: fileOf(said) });
    expect(parseHour((result as { text: string }).text)).toEqual(fileOf(said));
  });

  it("gives the same bytes whichever server is named or answers first", () => {
    const [h1, h2] = said.histories as [HistoryReading, HistoryReading];
    const [e1, e2] = said.events as [EventsReading, EventsReading];
    const texts = [[h1, h2], [h2, h1]].flatMap((histories) => [[e1, e2], [e2, e1]].map((read) => combine({ histories, events: read })));
    expect(texts.map((result) => result.ok && result.text)).toEqual(Array(4).fill(formatHour(fileOf(said))));
  });

  it("names the two servers of each kind that gave the readings, also when a spare stepped in", () => {
    expect(fileOf().servers).toEqual({ events: [E2, E1], history: [H1, H2] });
    // The first event server was down here, and the spare stepped in.
    expect(fileOf({ events: [events(E3), events(E2)], problems: [`${E1} could not be reached`] }).servers).toEqual({ events: [E3, E2], history: [H1, H2] });
  });

  it("does not wait 20 minutes when nobody is missing", () => {
    expect(combine({ now: CLOSES_AT + 120 }).ok).toBe(true);
  });
});

describe("two history servers that differ", () => {
  const cases: [string, Partial<HourHistory>, string][] = [
    ["first ledger", { first: FIRST + 1 }, "the hour's ledgers"],
    ["last ledger", { last: LAST - 1 }, "the hour's ledgers"],
    ["last ledger's hash", { lastHash: LAST_HASH.replace(/a$/, "b") }, "the hour's ledgers"],
    ["token side of the pool", { tokenReserve: hourHistory().tokenReserve + 1n }, "the pool"],
    ["XLM side of the pool", { xlmReserve: hourHistory().xlmReserve - 1n }, "the pool"],
    ["issuer's changes", { issuerFlagChanges: 1 }, "the issuer's settings"],
  ];

  it.each(cases)("give no file, even if only in the %s", (_what, changes, words) => {
    const why = `${H1} and ${H2} disagree about ${words}`;
    expect(combine({ histories: [history(H1), history(H2, changes)] })).toEqual(theyDisagree(why));
    expect(combine({ histories: [history(H1, changes), history(H2)] })).toEqual(theyDisagree(why));
  });

  it.each(cases)("still give no file after three days, and in the other order: %s", (_what, changes, words) => {
    const now = CLOSES_AT + 72 * 3600;
    expect(combine({ histories: [history(H2, changes), history(H1)], now })).toEqual(theyDisagree(`${H2} and ${H1} disagree about ${words}`));
  });

  it("are tested here in every field a history server gives", () => {
    expect(cases.flatMap(([, changes]) => Object.keys(changes)).sort()).toEqual(Object.keys(hourHistory()).sort());
  });

  it("give no file either when it is a third one that differs", () => {
    // The file names every server it came from, so each of them has to agree.
    const third = history("third.example", { tokenReserve: 1n });
    expect(combine({ histories: [...bothHistories(), third] }).ok).toBe(false);
  });
});

describe("two event servers that differ", () => {
  const prices = pricesOf(HOUR);
  const change = <T>(list: readonly T[], i: number, changes: Partial<T>): T[] => list.map((entry, j) => (i === j ? { ...entry, ...changes } : entry));
  const without = <T>(list: readonly T[], i: number): T[] => list.filter((_entry, j) => i !== j);

  const priceCases: [string, PriceReading[]][] = [
    ["one price differs in its last digit", change(prices, 6, { price: String(BigInt(prices[6]!.price) + 1n) })],
    ["one landing time differs by a second", change(prices, 6, { landed: prices[6]!.landed + 1 })],
    ["the reading at the hour's own start is missing", without(prices, 0)],
    ["a reading in the middle is missing", without(prices, 6)],
    ["the reading at the hour's end is missing", without(prices, 12)],
    ["all prices are missing", []],
    ["one stamp has a second price", [...prices, price(prices[6]!.stamp, { price: "1" })]],
  ];
  it.each(priceCases)("give no file: %s", (_what, other) => {
    const why = "disagree about the price";
    expect(combine({ events: [events(E1), events(E2, { prices: other })] })).toEqual(theyDisagree(`${E1} and ${E2} ${why}`));
    expect(combine({ events: [events(E2, { prices: other }), events(E1)] })).toEqual(theyDisagree(`${E2} and ${E1} ${why}`));
  });

  const flows = [flow("issued", FIRST, 50n), flow("frozen", FIRST + 9), flow("redeemed", LAST + 1, 20n), flow("frozen", NEWEST)];
  const flowCases: [string, Flow[]][] = [
    ["a flow on the hour's first ledger is missing", without(flows, 0)],
    ["a flow after the hour is missing, which the supply depends on", without(flows, 2)],
    ["a frozen holder is missing", without(flows, 1)],
    ["the very last event is missing", without(flows, 3)],
    ["every flow is missing", []],
    ["one amount differs by the smallest unit", change(flows, 0, { amount: 51n })],
    ["one id differs", change(flows, 0, { id: "another" })],
    ["one kind differs", change(flows, 0, { kind: "redeemed" })],
    ["one flow is on another ledger", change(flows, 0, { ledger: FIRST + 1 })],
    ["one server has a flow more", [...flows, flow("clawed_back", NEWEST, 1n)]],
  ];
  it.each(flowCases)("give no file: %s", (_what, other) => {
    const why = "disagree about issuing and redeeming";
    expect(combine({ events: [events(E1, { flows }), events(E2, { flows: other })] })).toEqual(theyDisagree(`${E1} and ${E2} ${why}`));
    expect(combine({ events: [events(E2, { flows: other }), events(E1, { flows })] })).toEqual(theyDisagree(`${E2} and ${E1} ${why}`));
  });

  it("do not hold up an hour for something that belongs to another one", () => {
    const other = events(E2, {
      prices: [price(STARTS_AT - 300, { price: "1" }), ...prices, price(CLOSES_AT + 300, { price: "2" })],
      flows: [flow("issued", FIRST - 1, 999n), ...flows],
    });
    expect(fileOf({ events: [events(E1, { flows }), other] })).toEqual(fileOf({ events: bothEvents({ flows }) }));
  });

  it("must also both agree with a third one, if three are given", () => {
    const three = (last: EventsReading) => [events(E1, { flows }), events(E2, { flows }), last];
    expect(fileOf({ events: three(events(E3, { flows })) }).servers.events).toEqual([E3, E2, E1]);
    expect(combine({ events: three(events(E3)) })).toEqual(theyDisagree(`${E1} and ${E3} disagree about issuing and redeeming`));
    expect(combine({ events: three(events(E3, { flows, prices: [] })) })).toEqual(theyDisagree(`${E1} and ${E3} disagree about the price`));
  });
});

describe("a server that is missing", () => {
  const otherHour = (server: string): HistoryReading => ({ ...history(server), hours: new Map([[HOUR - 1, hourHistory()]]) });
  const noTotal = (server: string): HistoryReading => ({ ...history(server), total: null });
  const oneSided: [string, Said, HourFile["servers"]][] = [
    ["the second history server is silent", { histories: [history(H1), silentHistory(H2)] }, { events: [E2, E1], history: [H1] }],
    ["the first history server is silent", { histories: [silentHistory(H1), history(H2)] }, { events: [E2, E1], history: [H2] }],
    ["a history server has only other hours", { histories: [history(H1), otherHour(H2)] }, { events: [E2, E1], history: [H1] }],
    ["a history server has no supply", { histories: [noTotal(H1), history(H2)] }, { events: [E2, E1], history: [H2] }],
    ["one event server is left", { events: [events(E1)] }, { events: [E1], history: [H1, H2] }],
    ["one of each is left", { histories: [silentHistory(H1), history(H2)], events: [events(E3)] }, { events: [E3], history: [H2] }],
  ];
  const problems = ["a.example could not be reached", "b.example answered with error 502"];

  it("counts for 20 minutes after the hour closed", () => {
    expect(ONE_SERVER_AFTER_SECS).toBe(1_200);
  });

  it.each(oneSided)("is waited for in the first 20 minutes when %s", (_what, said) => {
    const why = "waiting for a second server until the next run: a.example could not be reached; b.example answered with error 502";
    for (const now of [CLOSES_AT + 120, FIVE_PAST, CLOSES_AT + 1_199]) expect(combine({ ...said, problems, now })).toEqual(no(why));
  });

  it.each(oneSided)("is done without after 20 minutes when %s, and the file shows it", (_what, said, servers) => {
    for (const now of [CLOSES_AT + 1_200, CLOSES_AT + 1_201, CLOSES_AT + 2_100, CLOSES_AT + 72 * 3600]) {
      expect(fileOf({ ...said, problems, now })).toEqual({ ...fileOf(), servers });
    }
  });

  it.each(oneSided)("is never done without for an hour that two servers once disagreed about, such as when %s", (_what, said) => {
    const why = "two servers disagreed about it before, so one alone is not enough: a.example could not be reached; b.example answered with error 502";
    for (const now of [FIVE_PAST, CLOSES_AT + 1_200, CLOSES_AT + 72 * 3600]) expect(combine({ ...said, problems, now, disagreed: true })).toEqual(no(why));
  });

  it("makes no difference once two servers agree about such an hour", () => {
    for (const now of [FIVE_PAST, CLOSES_AT + 1_200]) expect(combine({ now, disagreed: true })).toEqual(combine());
  });

  it("is never made up for when nobody of its kind is left", () => {
    for (const now of [FIVE_PAST, CLOSES_AT + 1_200, CLOSES_AT + 72 * 3600]) {
      expect(combine({ histories: [silentHistory(H1), silentHistory(H2)], problems, now })).toEqual(no(problems.join("; ")));
      expect(combine({ histories: [otherHour(H1), noTotal(H2)], problems, now })).toEqual(no(problems.join("; ")));
      expect(combine({ histories: [], problems, now })).toEqual(no(problems.join("; ")));
      expect(combine({ events: [], problems, now })).toEqual(no(problems.join("; ")));
      expect(combine({ histories: [], events: [], problems, now })).toEqual(no(problems.join("; ")));
    }
  });

  it("does not hide that two servers of the other kind disagree", () => {
    const pools = [history(H1), history(H2, { tokenReserve: 1n })];
    const supplies = [history(H1), history(H2, {}, { ledger: NEWEST, amount: TOTAL + 1n })];
    const prices = [events(E1), events(E2, { prices: [] })];
    const flows = [events(E1), events(E2, { flows: [flow("issued", LAST, 1n)] })];
    for (const now of [FIVE_PAST, CLOSES_AT + 1_200]) {
      expect(combine({ histories: pools, events: [events(E1)], problems, now })).toEqual(theyDisagree(`${H1} and ${H2} disagree about the pool`));
      expect(combine({ histories: pools, events: [], problems, now })).toEqual(theyDisagree(`${H1} and ${H2} disagree about the pool`));
      expect(combine({ histories: supplies, events: [events(E1)], problems, now })).toEqual(theyDisagree(`${H1} and ${H2} disagree about the supply`));
      expect(combine({ histories: [history(H1), silentHistory(H2)], events: prices, problems, now })).toEqual(theyDisagree(`${E1} and ${E2} disagree about the price`));
      expect(combine({ histories: [silentHistory(H1), history(H2)], events: flows, problems, now })).toEqual(theyDisagree(`${E1} and ${E2} disagree about issuing and redeeming`));
      // A price belongs to an hour by its time alone, so this one shows even when no server of the other kind is left.
      expect(combine({ histories: [silentHistory(H1), silentHistory(H2)], events: prices, problems, now })).toEqual(theyDisagree(`${E1} and ${E2} disagree about the price`));
      expect(combine({ histories: [], events: prices, problems, now })).toEqual(theyDisagree(`${E1} and ${E2} disagree about the price`));
    }
  });

  it("still gives a reason when no server named its problem", () => {
    expect(combine({ histories: [] })).toEqual(no("no history server had this hour"));
    expect(combine({ events: [] })).toEqual(no("no event server had this hour"));
  });
});

describe("the supply when the hour ended", () => {
  const AT_THE_END = 10_000n;
  const flows = [
    flow("issued", LAST, 123n),
    flow("issued", LAST + 1, 500n),
    flow("redeemed", LAST + 5, 200n),
    flow("clawed_back", LAST + 10, 30n),
    flow("frozen", LAST + 10),
    flow("issued", LAST + 20, 7_000n),
  ];
  // What a server says the supply is, depending on the ledger it was at. All of these are the same 10000 at the hour's end.
  const totals: { ledger: number; amount: bigint }[] = [
    { ledger: LAST, amount: 10_000n },
    { ledger: LAST + 1, amount: 10_500n },
    { ledger: LAST + 4, amount: 10_500n },
    { ledger: LAST + 5, amount: 10_300n },
    { ledger: LAST + 9, amount: 10_300n },
    { ledger: LAST + 10, amount: 10_270n },
    { ledger: LAST + 19, amount: 10_270n },
    { ledger: LAST + 20, amount: 17_270n },
    { ledger: NEWEST, amount: 17_270n },
  ];

  it.each(totals)("is worked back from ledger $ledger", (total) => {
    expect(fileOf({ histories: bothHistories({}, total), events: bothEvents({ flows }) }).supply).toBe(String(AT_THE_END));
  });

  it("is the same from two servers that were at different ledgers", () => {
    for (const a of totals) {
      for (const b of totals) {
        const file = fileOf({ histories: [history(H1, {}, a), history(H2, {}, b)], events: bothEvents({ flows }) });
        expect(file.supply).toBe(String(AT_THE_END));
        expect(file.flows.issued).toBe("123");
      }
    }
  });

  it("gives no file when the two figures do not lead to the same one", () => {
    const why = `${H1} and ${H2} disagree about the supply`;
    for (const total of totals) {
      for (const wrong of [total.amount - 1n, total.amount + 1n]) {
        const other = { ...total, amount: wrong };
        expect(combine({ histories: [history(H1, {}, totals[0]), history(H2, {}, other)], events: bothEvents({ flows }) })).toEqual(theyDisagree(why));
        expect(combine({ histories: [history(H1, {}, other), history(H2, {}, totals[0])], events: bothEvents({ flows }) })).toEqual(theyDisagree(why));
      }
    }
    // The same figure from both cannot be right if something was issued in between.
    const same = (ledger: number) => ({ ledger, amount: 10_000n });
    expect(combine({ histories: [history(H1, {}, same(LAST)), history(H2, {}, same(LAST + 1))], events: bothEvents({ flows }) })).toEqual(theyDisagree(why));
  });

  it("does not come from a figure that is older than the hour's end", () => {
    const old = { ledger: LAST - 1, amount: AT_THE_END };
    const why = "a supply figure is from before the hour closed";
    expect(combine({ histories: [history(H1, {}, old), history(H2)] })).toEqual(no(why));
    expect(combine({ histories: [history(H1), history(H2, {}, old)] })).toEqual(no(why));
    expect(combine({ histories: [history(H1, {}, old)], now: CLOSES_AT + 1_200 })).toEqual(no(why));
  });

  it("does not come from a figure that is newer than the events read", () => {
    const why = "a supply figure is newer than the events read";
    const newer = { ledger: NEWEST + 1, amount: TOTAL };
    expect(combine({ histories: [history(H1, {}, newer), history(H2)] })).toEqual(no(why));
    expect(combine({ histories: [history(H1), history(H2, {}, newer)] })).toEqual(no(why));
    expect(combine({ histories: [history(H1), history(H2, {}, newer)], events: bothEvents({ to: NEWEST + 1 }) }).ok).toBe(true);
  });

  it("can be zero and never less", () => {
    const issuedSince = bothEvents({ flows: [flow("issued", LAST + 1, 500n)] });
    const from = (amount: bigint) => bothHistories({}, { ledger: NEWEST, amount });
    expect(fileOf({ histories: from(501n), events: issuedSince }).supply).toBe("1");
    expect(fileOf({ histories: from(500n), events: issuedSince }).supply).toBe("0");
    expect(combine({ histories: from(499n), events: issuedSince })).toEqual(no("Not a valid saved hour: supply is not written the expected way."));
  });

  it("keeps every digit of numbers far larger than a computer counts with", () => {
    const total = 123_456_789_012_345_678_901_234_567_890n;
    const huge = 10n ** 29n + 1n;
    const file = fileOf({
      histories: bothHistories({ tokenReserve: huge, xlmReserve: huge + 1n }, { ledger: NEWEST, amount: total }),
      events: bothEvents({ flows: [flow("issued", LAST, huge), flow("redeemed", LAST, huge + 2n), flow("redeemed", LAST + 1, 1n)] }),
    });
    expect(file.supply).toBe("123456789012345678901234567891");
    expect(file.pool).toMatchObject({ token_reserve: "100000000000000000000000000001", xlm_reserve: "100000000000000000000000000002" });
    expect(file.flows).toMatchObject({ issued: "100000000000000000000000000001", redeemed: "100000000000000000000000000003" });
  });

  it("steps from hour to hour by exactly what was issued and redeemed", () => {
    const before = hourHistory({ first: FIRST - 720, last: FIRST - 1, lastHash: "0".repeat(64) });
    const server = (name: string): HistoryReading => ({ ...history(name), hours: new Map([[HOUR, hourHistory()], [HOUR - 1, before]]) });
    const both = {
      histories: [server(H1), server(H2)],
      events: bothEvents({ prices: [...pricesOf(HOUR - 1).slice(0, 12), ...pricesOf(HOUR)], flows: [flow("redeemed", FIRST - 1, 10n), ...BUSY.filter((entry) => entry.ledger >= FIRST)] }),
    };
    const [older, newer] = [fileOf({ ...both, hour: HOUR - 1 }), fileOf(both)];
    expect(older).toMatchObject({ hour: HOUR - 1, starts: "2026-12-30T00:00:00Z", ledgers: { first: FIRST - 720, last: FIRST - 1 } });
    expect(older.price.readings).toEqual(pricesOf(HOUR - 1));
    expect(older.flows).toMatchObject({ issued: "0", redeemed: "10" });
    expect(BigInt(newer.supply) - BigInt(older.supply)).toBe(1_011n - 305n - 42n);
  });
});

describe("what belongs to the hour", () => {
  const withFlow = (ledger: number) => fileOf({ events: bothEvents({ flows: (["issued", "redeemed", "clawed_back", "frozen"] as const).map((kind) => flow(kind, ledger, 9n)) }) }).flows;
  const NOTHING = { issued: "0", redeemed: "0", clawed_back: "0", clawbacks: 0, freezes: 0, issuer_flag_changes: 0 };
  const ONE_OF_EACH = { issued: "9", redeemed: "9", clawed_back: "9", clawbacks: 1, freezes: 1, issuer_flag_changes: 0 };

  it.each([
    ["the ledger before the first", FIRST - 1, NOTHING],
    ["the first ledger", FIRST, ONE_OF_EACH],
    ["the last ledger", LAST, ONE_OF_EACH],
    ["the ledger after the last", LAST + 1, NOTHING],
  ])("%s", (_where, ledger, flows) => {
    expect(withFlow(ledger)).toEqual(flows);
  });

  it("counts frozen holders, and leaves the supply alone for them", () => {
    const frozen = Array.from({ length: 7 }, (_, i) => flow("frozen", FIRST + i));
    const file = fileOf({ events: bothEvents({ flows: [...frozen, flow("frozen", LAST + 1)] }) });
    expect(file.flows).toEqual({ ...NOTHING, freezes: 7 });
    expect(file.supply).toBe(String(TOTAL));
  });

  it("keeps the 13 stamps from h:00 to (h+1):00, oldest first, whatever order they came in", () => {
    const wide = [price(STARTS_AT - 300), ...pricesOf(HOUR), price(CLOSES_AT + 300)].reverse();
    expect(fileOf({ events: bothEvents({ prices: wide }) }).price.readings).toEqual(pricesOf(HOUR));
  });

  it("keeps the later price of a stamp that was sent twice", () => {
    const prices = pricesOf(HOUR);
    const again = price(prices[3]!.stamp, { price: "77", landed: prices[3]!.landed + 5 });
    const readings = fileOf({ events: bothEvents({ prices: [...prices, again] }) }).price.readings;
    expect(readings).toEqual(prices.map((reading, i) => (i === 3 ? again : reading)));
  });

  it("does not turn a feed that stood still into a number", () => {
    const file = fileOf({ events: bothEvents({ prices: [] }) });
    expect(file.price.readings).toEqual([]);
    expect(signalsFor(file, null)).toEqual({ ok: false, why: "only 0 of 12 price readings are good, and 9 are needed" });
  });

  it.each([
    ["landed before its own stamp", { landed: STARTS_AT + 299 }, "price.readings[1].landed is not within 120 seconds of its stamp"],
    ["landed too late", { landed: STARTS_AT + 300 + 121 }, "price.readings[1].landed is not within 120 seconds of its stamp"],
    ["is not on a five minute mark", { stamp: STARTS_AT + 301 }, "price.readings[1].stamp is not one of this hour's times"],
    ["is below zero", { price: "-1" }, "price.readings[1].price is not written the expected way"],
  ])("gives a reason, and no file, when a price %s", (_what, changes, problem) => {
    const prices = pricesOf(HOUR).map((reading, i) => (i === 1 ? { ...reading, ...changes } : reading));
    expect(combine({ events: bothEvents({ prices }) })).toEqual(no(`Not a valid saved hour: ${problem}.`));
  });

  it("does not hide a mistake in the program itself behind such a reason", () => {
    const broken: PriceReading = { ...price(STARTS_AT + 300), get landed(): number { throw new TypeError("a mistake"); } };
    expect(() => combine({ events: [events(E1, { prices: [broken] })], now: CLOSES_AT + 1_200 })).toThrow(new TypeError("a mistake"));
  });
});
