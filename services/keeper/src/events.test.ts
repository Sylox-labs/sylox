import { nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { HOUR_SECS } from "@sylox/recompute";
import { describe, expect, it } from "vitest";
import { readEvents, type EventsReading } from "./events.js";
import { NO_ANSWER, changing, connect, noFault, withFault, type Fault, type Question } from "./testing/connect.js";
import {
  EVENTS_SPARE as SERVER,
  TOKEN,
  amount,
  eventId,
  eventServer,
  makeEvent,
  network,
  priceUpdate,
  symbol,
  tokenEvent,
  type EventHistory,
  type FakeEvent,
  type Ledger,
} from "./testing/fake-servers.js";
import { openTape } from "./testing/tape.js";

const START = TOKEN.firstHour * HOUR_SECS;
const FROM = 9_000_000;
const TO = 9_000_719;
/** The hour's ledgers close every five seconds, the first one at its very start. */
const ledger = (sequence: number): Ledger => ({ sequence, closedAt: START + (sequence - FROM) * 5 });

const mint = (sequence: number, value: bigint, place = 1) => tokenEvent("mint", ledger(sequence), place, amount(value));
const issued = (sequence: number, value: bigint, place = 1) => ({ id: eventId(sequence, place), ledger: sequence, kind: "issued", amount: value });

interface Asking extends Partial<EventHistory> {
  from?: number;
  to?: number;
  fault?: Fault;
}

async function read(events: readonly FakeEvent[], { from = FROM, to = TO, fault = noFault, ...has }: Asking = {}): Promise<EventsReading & { asked: Question[] }> {
  const servers = network([SERVER, eventServer({ events, oldest: FROM - 1_000, latest: TO + 10, ...has })]);
  const { http, asked } = connect(withFault(servers, fault));
  return { ...(await readEvents(http, SERVER, TOKEN, from, to)), asked };
}

const isAbout = (contract: string) => (question: Question) => (question.rpc!.params.filters as { contractIds: string[] }[])[0]!.contractIds[0] === contract;
const aboutFeed = isAbout(TOKEN.feed.contract);
const aboutToken = isAbout(TOKEN.contract);

/** Changes what the server says about the token's events. */
const changingMoves = (change: (result: any) => unknown): Fault => changing(aboutToken, ({ result }) => ({ result: change(result) }));

describe("a whole reading", () => {
  const EVENTS = [
    priceUpdate(ledger(FROM + 6), START, [["BTC", 4_802_915_955_923_434_081n], ["TEST", 99_985_553_430_533n]]),
    mint(FROM + 10, 1_000n),
    tokenEvent("burn", ledger(FROM + 20), 1, amount(200n)),
    priceUpdate(ledger(FROM + 66), START + 300, [["TEST", 99_980_756_071_925n], ["EURC", 106_365_906_804_490n]]),
    tokenEvent("clawback", ledger(FROM + 70), 1, amount(30n)),
    tokenEvent("set_authorized", ledger(FROM + 80), 1, nativeToScVal(false)),
  ];

  it("holds the prices and every movement of the token, in the order they happened", async () => {
    const { asked: _, ...reading } = await read(EVENTS);
    expect(reading).toEqual({
      server: "events-spare.example",
      to: TO,
      prices: [
        { stamp: START, price: "99985553430533", landed: START + 30 },
        { stamp: START + 300, price: "99980756071925", landed: START + 330 },
      ],
      flows: [
        { id: eventId(FROM + 10, 1), ledger: FROM + 10, kind: "issued", amount: 1_000n },
        { id: eventId(FROM + 20, 1), ledger: FROM + 20, kind: "redeemed", amount: 200n },
        { id: eventId(FROM + 70, 1), ledger: FROM + 70, kind: "clawed_back", amount: 30n },
        { id: eventId(FROM + 80, 1), ledger: FROM + 80, kind: "frozen", amount: 0n },
      ],
    });
  });

  it("asks for everything the feed says, and for four kinds of events of the token", async () => {
    const { asked } = await read(EVENTS);
    const pagination = { limit: 1_000 };
    const kinds = ["mint", "burn", "clawback", "set_authorized"].map((name) => [symbol(name).toXDR("base64"), "**"]);
    expect(asked.map(({ url, rpc }) => ({ url, method: rpc!.method, params: rpc!.params }))).toEqual([
      { url: SERVER.url, method: "getEvents", params: { filters: [{ type: "contract", contractIds: [TOKEN.feed.contract] }], startLedger: FROM, pagination } },
      { url: SERVER.url, method: "getEvents", params: { filters: [{ type: "contract", contractIds: [TOKEN.contract], topics: kinds }], startLedger: FROM, pagination } },
    ]);
  });

  it("is empty when nothing happened", async () => {
    expect(await read([])).toMatchObject({ to: TO, prices: [], flows: [] });
  });

  it("gives nothing when the server cannot be reached for either question", async () => {
    await expect(read(EVENTS, { fault: (question, reply) => (aboutFeed(question) ? NO_ANSWER : reply) })).rejects.toThrow("events-spare.example could not be reached");
    await expect(read(EVENTS, { fault: (question, reply) => (aboutToken(question) ? NO_ANSWER : reply) })).rejects.toThrow("events-spare.example could not be reached");
  });
});

describe("a list of events", () => {
  it("covers the first and the last ledger asked for, and nothing outside them", async () => {
    const events = [FROM - 1, FROM, FROM + 1, TO - 1, TO, TO + 1, TO + 2].map((sequence, i) => mint(sequence, BigInt(i)));
    const everything: Fault = changingMoves((result) => ({ ...result, events }));
    const expected = [issued(FROM, 1n), issued(FROM + 1, 2n), issued(TO - 1, 3n), issued(TO, 4n)];
    expect((await read(events)).flows).toEqual(expected);
    // The same from a server that sends more than it was asked for.
    expect((await read(events, { fault: everything })).flows).toEqual(expected);
  });

  it.each([
    { ledgersPerQuestion: 10_000, questions: 1 },
    { ledgersPerQuestion: 721, questions: 1 },
    { ledgersPerQuestion: 720, questions: 1 },
    // Each further question starts at the last ledger of the one before.
    { ledgersPerQuestion: 719, questions: 2 },
    { ledgersPerQuestion: 361, questions: 2 },
    { ledgersPerQuestion: 100, questions: 8 },
  ])("is followed to its end when the server stops without an error after $ledgersPerQuestion ledgers", async ({ ledgersPerQuestion, questions }) => {
    const every60 = Array.from({ length: 12 }, (_, i) => FROM + 59 + i * 60);
    const { flows, asked } = await read(every60.map((sequence, i) => mint(sequence, BigInt(i + 1))), { ledgersPerQuestion });
    expect(flows).toEqual(every60.map((sequence, i) => issued(sequence, BigInt(i + 1))));
    expect(asked.filter(aboutToken)).toHaveLength(questions);
  });

  it("goes on from the server's own cursor, without the ledger to start from", async () => {
    const { asked } = await read([mint(FROM, 1n)], { ledgersPerQuestion: 500 });
    const places = asked.filter(aboutToken).map(({ rpc }) => ({ ...rpc!.params, filters: undefined }));
    expect(places).toEqual([
      { filters: undefined, startLedger: FROM, pagination: { limit: 1_000 } },
      { filters: undefined, pagination: { limit: 1_000, cursor: `${(((BigInt(FROM) + 500n) << 32n) - 1n).toString().padStart(19, "0")}-4294967295` } },
    ]);
  });

  /** So many events in each of these ledgers, with amounts 1, 2, 3 and so on. */
  function crowd(perLedger: Record<number, number>): FakeEvent[] {
    let i = 0;
    return Object.entries(perLedger).flatMap(([sequence, many]) => Array.from({ length: many }, (_, place) => mint(Number(sequence), BigInt(++i), place + 1)));
  }
  const amounts = (reading: EventsReading) => reading.flows.map((flow) => Number(flow.amount));
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it.each([
    ["end in the middle of a ledger", { [FROM]: 700, [FROM + 1]: 700, [FROM + 2]: 700, [TO]: 400 }, 2_500, 3],
    ["end between two ledgers", { [FROM]: 1_000, [FROM + 1]: 1_000, [TO]: 3 }, 2_003, 3],
    ["end in the middle of the very last ledger", { [TO]: 1_500, [TO + 1]: 100 }, 1_500, 2],
    ["end exactly with the last event of the last ledger", { [TO]: 1_000 }, 1_000, 2],
    ["are one event short of full", { [TO]: 999 }, 999, 1],
  ])("is whole when full pages %s", async (_name, perLedger, expected, questions) => {
    const reading = await read(crowd(perLedger));
    expect(amounts(reading)).toEqual(upTo(expected));
    expect(reading.asked.filter(aboutToken)).toHaveLength(questions);
  });

  it("is whole when the last ledger is also the server's newest and fills a page", async () => {
    const reading = await read(crowd({ [TO]: 1_000 }), { latest: TO });
    expect(amounts(reading)).toEqual(upTo(1_000));
    expect(reading.asked.filter(aboutToken)).toHaveLength(2);
  });

  it("counts an event once when the server sends it twice", async () => {
    const events = [mint(FROM + 1, 5n), mint(FROM + 2, 7n), mint(FROM + 600, 9n)];
    const twice: Fault = changingMoves((result) => ({ ...result, events: [events[1], ...result.events, ...result.events] }));
    const { flows } = await read(events, { ledgersPerQuestion: 500, fault: twice });
    expect(flows.map((flow) => flow.id).sort()).toEqual(events.map((event) => event.id));
    expect(flows.map((flow) => flow.amount).sort()).toEqual([5n, 7n, 9n]);
  });

  it("is refused when the server has not got to its last ledger yet", async () => {
    await expect(read([], { latest: TO - 1 })).rejects.toThrow("events-spare.example has not reached the end of the hour yet");
    expect((await read([mint(TO, 4n)], { latest: TO })).flows).toEqual([issued(TO, 4n)]);
  });

  it("is refused when the server falls back behind its last ledger between two pages", async () => {
    let questions = 0;
    const fallingBack = changingMoves((result) => (++questions === 1 ? result : { ...result, latestLedger: TO - 1 }));
    await expect(read([mint(FROM, 1n)], { ledgersPerQuestion: 500, fault: fallingBack })).rejects.toThrow("events-spare.example has not reached the end of the hour yet");
  });

  it("is refused when the server does not go back that far", async () => {
    await expect(read([], { oldest: FROM + 1 })).rejects.toThrow(`events-spare.example refused getEvents: startLedger must be within the ledger range: ${FROM + 1} - ${TO + 10}`);
  });

  it("is refused when the server stays at the same place", async () => {
    const asked: Question[] = [];
    const stuck: Fault = (question, reply) => {
      if (!aboutToken(question)) return reply;
      asked.push(question);
      const { result } = reply.body as { result: object };
      return { ...reply, body: { result: { ...result, cursor: eventId(FROM + 5, 1) } } };
    };
    await expect(read([], { fault: stuck })).rejects.toThrow("events-spare.example stopped before the end of the hour");
    expect(asked).toHaveLength(2);
  });

  it("is given up after 201 questions when the server hardly moves", async () => {
    // With two ledgers for each question, every question gets one ledger further.
    const last = await read([mint(FROM + 201, 8n)], { to: FROM + 201, ledgersPerQuestion: 2 });
    expect(last.flows).toEqual([issued(FROM + 201, 8n)]);
    expect(last.asked.filter(aboutToken)).toHaveLength(201);

    let asked = 0;
    const counting: Fault = (_question, reply) => {
      asked++;
      return reply;
    };
    await expect(read([], { to: FROM + 202, ledgersPerQuestion: 2, fault: counting })).rejects.toThrow("events-spare.example stopped before the end of the hour");
    expect(asked).toBe(201);
  });

  const without = (name: string) => (result: any) => {
    const { [name]: _, ...rest } = result;
    return rest;
  };
  it.each([
    ["no list", without("events")],
    ["null for a list", (result: any) => ({ ...result, events: null })],
    ["no cursor", without("cursor")],
    ["an empty cursor", (result: any) => ({ ...result, cursor: "" })],
    ["no newest ledger", without("latestLedger")],
    ["zero for its newest ledger", (result: any) => ({ ...result, latestLedger: 0 })],
    ["a text for its newest ledger", (result: any) => ({ ...result, latestLedger: String(result.latestLedger) })],
  ])("is refused when the server gives %s", async (_name, change) => {
    await expect(read([mint(FROM, 1n)], { fault: changingMoves(change) })).rejects.toThrow("events-spare.example gave an answer about events that could not be read");
  });

  // An event without a ledger would be outside every hour, and events without an id would all pass for the same one.
  describe("whose events lack a field or do not fit together", () => {
    const EVENTS = [mint(FROM + 1, 5n), mint(FROM + 2, 7n)];
    const lacking = (name: string) => changingMoves((result) => ({ ...result, events: result.events.map(without(name)) }));

    it("is refused without their ledger", async () => {
      await expect(read(EVENTS, { fault: lacking("ledger") })).rejects.toThrow("could not be read");
    });

    it("is refused without their id", async () => {
      await expect(read(EVENTS, { fault: lacking("id") })).rejects.toThrow("could not be read");
    });

    // The ledger decides the hour, and the id begins with it.
    it("is refused when an id begins with another ledger", async () => {
      const moved = changingMoves((result) => ({ ...result, events: result.events.map((event: any) => ({ ...event, ledger: event.ledger + 1 })) }));
      await expect(read(EVENTS, { fault: moved })).rejects.toThrow("events-spare.example gave an answer about events that could not be read");
    });

    it.each(["topic", "value"])("is refused without their %s", async (name) => {
      await expect(read(EVENTS, { fault: lacking(name) })).rejects.toThrow("events-spare.example gave an answer about the token that could not be read");
    });
  });
});

describe("the feed's prices", () => {
  const STAMP = START + 300;
  /** An update that reached the ledger so many seconds after its stamp. */
  const landing = (after: number, prices: [string, bigint][] = [["TEST", 5n]]) => priceUpdate({ sequence: FROM + 60 + after, closedAt: STAMP + after }, STAMP, prices);
  const feedEvent = (topic: xdr.ScVal[], value: xdr.ScVal, sequence = FROM + 66) => makeEvent(TOKEN.feed.contract, ledger(sequence), 2, topic, value);
  const TIME = nativeToScVal(STAMP * 1_000, { type: "u64" });
  const updateWith = (price: xdr.ScVal) => nativeToScVal({ update_data: [[symbol("TEST"), price]] }, { type: { update_data: ["symbol", undefined] } });

  it.each([0, 1, 31, 119, 120])("count when they land %d seconds after their stamp", async (after) => {
    expect((await read([landing(after)])).prices).toEqual([{ stamp: STAMP, price: "5", landed: STAMP + after }]);
  });

  it.each([121, 180, 400])("are left out when they land %d seconds after their stamp", async (after) => {
    expect((await read([landing(after)])).prices).toEqual([]);
  });

  it("keep a price of zero, because it was given", async () => {
    expect((await read([landing(30, [["TEST", 0n]])])).prices).toEqual([{ stamp: STAMP, price: "0", landed: STAMP + 30 }]);
  });

  it("leave out a price below zero", async () => {
    expect((await read([landing(30, [["TEST", -1n]])])).prices).toEqual([]);
  });

  it("keep every digit", async () => {
    const huge = 170_141_183_460_469_231_731_687_303_715_884_105_727n;
    expect((await read([landing(30, [["TEST", huge]])])).prices).toEqual([{ stamp: STAMP, price: huge.toString(), landed: STAMP + 30 }]);
  });

  it("have a gap, and no zero, when an update names other tokens but not this one", async () => {
    const events = [priceUpdate(ledger(FROM + 6), START, [["TEST", 1n]]), landing(30, [["BTC", 9n], ["TESTX", 8n], ["TES", 7n], ["test", 6n]]), priceUpdate(ledger(FROM + 126), START + 600, [["TEST", 3n]])];
    expect((await read(events)).prices.map(({ stamp, price }) => [stamp, price])).toEqual([
      [START, "1"],
      [START + 600, "3"],
    ]);
    expect((await read([landing(30, [])])).prices).toEqual([]);
  });

  it("are told apart from tokens the feed names by their contract", async () => {
    const byContract: [xdr.ScVal, xdr.ScVal][] = [[nativeToScVal(TOKEN.contract, { type: "address" }), amount(9n)], [symbol("TEST"), amount(5n)]];
    const value = nativeToScVal({ update_data: byContract }, { type: { update_data: ["symbol", undefined] } });
    expect((await read([feedEvent([symbol("REFLECTOR"), symbol("update"), TIME], value)])).prices).toMatchObject([{ price: "5" }]);
  });

  it("are not looked for in the feed's other events", async () => {
    const other = [
      feedEvent([symbol("REFLECTOR"), symbol("config"), TIME], updateWith(amount(5n)), FROM + 61),
      feedEvent([symbol("REFLECTOR"), symbol("update")], updateWith(amount(5n)), FROM + 62),
      feedEvent([symbol("upgraded")], nativeToScVal(3, { type: "u32" }), FROM + 63),
      feedEvent([], nativeToScVal(null), FROM + 64),
      feedEvent([symbol("update"), symbol("REFLECTOR"), TIME], updateWith(amount(5n)), FROM + 65),
    ];
    expect((await read(other)).prices).toEqual([]);
    expect((await read([...other, landing(30)])).prices).toHaveLength(1);
  });

  it("keep both when the feed gives one stamp twice, in the order they landed", async () => {
    const events = [landing(25, [["TEST", 4n]]), landing(45, [["TEST", 6n]])];
    expect((await read(events)).prices).toEqual([
      { stamp: STAMP, price: "4", landed: STAMP + 25 },
      { stamp: STAMP, price: "6", landed: STAMP + 45 },
    ]);
  });

  it.each([
    ["the price is a text", feedEvent([symbol("REFLECTOR"), symbol("update"), TIME], updateWith(nativeToScVal("5")))],
    ["the price is a small number type", feedEvent([symbol("REFLECTOR"), symbol("update"), TIME], updateWith(nativeToScVal(5, { type: "u32" })))],
    ["the price is empty", feedEvent([symbol("REFLECTOR"), symbol("update"), TIME], updateWith(nativeToScVal(null)))],
    ["the update holds no prices", feedEvent([symbol("REFLECTOR"), symbol("update"), TIME], nativeToScVal({ other: 1n }, { type: { other: ["symbol", "i128"] } }))],
    ["the update is empty", feedEvent([symbol("REFLECTOR"), symbol("update"), TIME], nativeToScVal(null))],
    ["the bytes are damaged", { ...landing(30), value: landing(30).value.slice(0, 40) }],
    ["the bytes are not there", { ...landing(30), value: "" }],
    ["the time it landed is missing", { ...landing(30), ledgerClosedAt: undefined as unknown as string }],
  ])("are never made up when %s", async (_name, event) => {
    await expect(read([event])).rejects.toThrow("events-spare.example gave an answer about the price that could not be read");
  });
});

describe("the token's movements", () => {
  const move = (name: Parameters<typeof tokenEvent>[0], value: xdr.ScVal) => tokenEvent(name, ledger(FROM + 10), 1, value);
  const withMemo = (value: xdr.ScVal, memo: xdr.ScVal) =>
    xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: symbol("amount"), val: value }), new xdr.ScMapEntry({ key: symbol("to_muxed_id"), val: memo })]);
  const seen = async (event: FakeEvent) => (await read([event])).flows.map(({ kind, amount: moved }) => [kind, moved]);

  it.each([
    ["mint", amount(12_345n), "issued", 12_345n],
    ["mint", amount(0n), "issued", 0n],
    ["mint", amount(170_141_183_460_469_231_731_687_303_715_884_105_727n), "issued", 170_141_183_460_469_231_731_687_303_715_884_105_727n],
    ["mint", withMemo(amount(777n), nativeToScVal(42n, { type: "u64" })), "issued", 777n],
    ["mint", withMemo(amount(778n), nativeToScVal("order 7")), "issued", 778n],
    ["mint", withMemo(amount(779n), nativeToScVal(new Uint8Array(32))), "issued", 779n],
    ["burn", amount(55n), "redeemed", 55n],
    ["clawback", amount(66n), "clawed_back", 66n],
    ["set_authorized", nativeToScVal(false), "frozen", 0n],
  ] as const)("take a %s as what it is", async (name, value, kind, moved) => {
    expect(await seen(move(name, value))).toEqual([[kind, moved]]);
  });

  it("do not count a holder who may use the token again as frozen", async () => {
    expect(await seen(move("set_authorized", nativeToScVal(true)))).toEqual([]);
  });

  it("are not looked for in the token's other events, or in other tokens", async () => {
    const other = [
      makeEvent(TOKEN.contract, ledger(FROM + 1), 1, [symbol("transfer")], amount(1n)),
      makeEvent(TOKEN.contract, ledger(FROM + 2), 1, [symbol("approve")], amount(1n)),
      makeEvent(TOKEN.contract, ledger(FROM + 3), 1, [symbol("set_admin")], amount(1n)),
      makeEvent(TOKEN.pool, ledger(FROM + 4), 1, [symbol("mint")], amount(1n)),
      makeEvent(TOKEN.feed.contract, ledger(FROM + 5), 1, [symbol("mint")], amount(1n)),
    ];
    expect((await read(other)).flows).toEqual([]);
    expect((await read([...other, mint(FROM + 6, 1n)])).flows).toHaveLength(1);
  });

  it.each([
    ["a mint of less than nothing", move("mint", amount(-1n))],
    ["a mint of a small number type", move("mint", nativeToScVal(5, { type: "u32" }))],
    ["a mint of a text", move("mint", nativeToScVal("5"))],
    ["a mint of nothing", move("mint", nativeToScVal(null))],
    ["a mint with a memo and no amount", move("mint", nativeToScVal({ to_muxed_id: 5n }, { type: { to_muxed_id: ["symbol", "u64"] } }))],
    ["a mint with a memo and a wrong amount", move("mint", withMemo(nativeToScVal("5"), nativeToScVal(1n, { type: "u64" })))],
    ["a burn of less than nothing", move("burn", amount(-1n))],
    ["a clawback of a yes", move("clawback", nativeToScVal(true))],
    ["a freeze that says neither yes nor no", move("set_authorized", nativeToScVal(0, { type: "u32" }))],
    ["a freeze that says nothing", move("set_authorized", nativeToScVal(null))],
    ["damaged bytes", { ...mint(FROM, 1n), value: "AAAA" }],
  ])("are never made up from %s", async (_name, event) => {
    await expect(read([event])).rejects.toThrow("events-spare.example gave an answer about the token that could not be read");
  });

  it("are refused when the server sends an event nobody asked for", async () => {
    const transfer = makeEvent(TOKEN.contract, ledger(FROM + 1), 1, [symbol("transfer")], amount(1n));
    await expect(read([], { fault: changingMoves((result) => ({ ...result, events: [transfer] })) })).rejects.toThrow("events-spare.example gave an answer about the token that could not be read");
  });
});

it("the made-up events have the same bytes as recorded ones", async () => {
  const { rows } = await openTape();
  const isEvent = (row: unknown): row is Omit<FakeEvent, "contractId"> => typeof row === "object" && row !== null && "topic" in row;
  const decode = (value: string): any => scValToNative(xdr.ScVal.fromXDR(value, "base64"));
  const kinds = new Map<string, number>();
  for (const recorded of rows.filter(isEvent)) {
    const place = Number((BigInt(recorded.id.split("-")[0]!) & 0xffff_ffffn) >> 12n);
    const its: Ledger = { sequence: recorded.ledger, closedAt: Date.parse(recorded.ledgerClosedAt) / 1_000 };
    const name = decode(recorded.topic[0]!);
    const isUpdate = name === "REFLECTOR";
    const made = isUpdate
      ? priceUpdate(its, Number(decode(recorded.topic[2]!)) / 1_000, decode(recorded.value).update_data, place)
      : tokenEvent(name, its, place, amount(decode(recorded.value)));
    kinds.set(name, (kinds.get(name) ?? 0) + 1);
    // The holder and the token are made up, so for a movement only its name can be the same.
    const topics = isUpdate ? 3 : 1;
    expect(made.topic).toHaveLength(recorded.topic.length);
    expect({ ...made, topic: made.topic.slice(0, topics) }).toMatchObject({ ledger: recorded.ledger, ledgerClosedAt: recorded.ledgerClosedAt, topic: recorded.topic.slice(0, topics), value: recorded.value });
    expect(made.id.split("-")[0]).toBe(recorded.id.split("-")[0]);
  }
  expect([...kinds.keys()].sort()).toEqual(["REFLECTOR", "burn", "mint"]);
});
