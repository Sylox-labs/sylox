import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { HOUR_SECS, formatHour, parseHour, signalsFor, type HourFile } from "@sylox/recompute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cursorBefore } from "./answers.js";
import { loadConfig, type Server, type TokenSource } from "./config.js";
import { WIPED } from "./history.js";
import { measureToken, type MeasureReport } from "./measure.js";
import type { Http } from "./net.js";
import { hourPath, writeHourText } from "./store.js";
import { NO_ANSWER, changing, connect, isFor, noFault, withFault, type Fault, type Question, type Reply, type Servers } from "./testing/connect.js";
import {
  EVENTS_A,
  EVENTS_B,
  EVENTS_SPARE,
  HISTORY_A,
  HISTORY_B,
  TOKEN,
  eventServer,
  historyServer,
  network,
  priceUpdate,
  reserves,
  steadyLedgers,
  type FakeEvent,
  type History,
} from "./testing/fake-servers.js";
import { testnet, type Testnet } from "./testing/fake-testnet.js";
import { FIXTURES, openTape } from "./testing/tape.js";

const MINUTE = 60;

const folders: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

async function newFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "keeper-measure-"));
  folders.push(folder);
  return folder;
}

/** Every file in a folder, by its path inside it. */
async function filesIn(folder: string): Promise<Record<string, string>> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  const paths = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return Object.fromEntries(await Promise.all(paths.sort().map(async (path) => [relative(folder, path), await readFile(path, "utf8")] as const)));
}

interface Run {
  report: MeasureReport;
  /** The hours it wrote, and the notes about hours that two servers disagreed about. */
  files: Record<string, string>;
  notes: Record<string, string>;
  asked: Question[];
}

interface Places {
  servers: Servers;
  config: { historyServers: Server[]; eventServers: Server[] };
  token: TokenSource;
}

/** One run of the keeper in empty folders, except for the hours saved before and the hours that got a note before. */
async function runAt(now: number, { servers, config, token }: Places, saved: Iterable<readonly [number, string]>, noted: number[] = []): Promise<Run> {
  const folder = await newFolder();
  const dirs = { data: join(folder, "data"), out: join(folder, "out") };
  for (const [hour, text] of saved) await writeHourText(dirs.data, token.folder, hour, text);
  for (const hour of noted) await writeHourText(dirs.data, token.folder, hour, "a and b disagree\n", ".disagreed");
  const { http, asked } = connect(servers);
  const report = await measureToken(http, config, token, dirs, now);
  const written = Object.entries(await filesIn(dirs.out));
  const [files, notes] = [true, false].map((isHour) => Object.fromEntries(written.filter(([path]) => path.endsWith(".json") === isHour))) as [Run["files"], Run["notes"]];
  // The workflow saves nothing when the program says that there is nothing to save.
  expect([report.saved.length, report.noted]).toEqual([Object.keys(files).length, Object.keys(notes).length]);
  return { report, files, notes, asked };
}

const down =
  (...servers: Server[]): Fault =>
  (question, reply) =>
    servers.some((server) => isFor(server, question)) ? NO_ANSWER : reply;

const isAbout = (contract: string) => (question: Question) => question.text.includes(contract);

/** Changes the list of events in an answer. */
const events = (change: (list: FakeEvent[]) => FakeEvent[]) => (body: any) => ({ ...body, result: { ...body.result, events: change(body.result.events) } });

/** The time a price update is for. */
const stampOf = (event: FakeEvent) => Number(scValToNative(xdr.ScVal.fromXDR(event.topic[2]!, "base64"))) / 1_000;

function withPrices(event: FakeEvent, change: (prices: [string, bigint][]) => [string, bigint][]): FakeEvent {
  const { update_data: prices } = scValToNative(xdr.ScVal.fromXDR(event.value, "base64")) as { update_data: [string, bigint][] };
  return { ...event, value: priceUpdate({ sequence: 1, closedAt: 0 }, 0, change(prices)).value };
}

/** One event server has a slightly higher price at some times. */
const otherPrice = (server: Server, feed: TokenSource["feed"], isOff: (stamp: number) => boolean): Fault =>
  changing(
    (question) => isFor(server, question) && isAbout(feed.contract)(question),
    events((list) => list.map((event) => (isOff(stampOf(event)) ? withPrices(event, (prices) => prices.map(([name, price]) => [name, name === feed.symbol ? price + 1n : price])) : event))),
  );

/** "a and b disagree about something", in either order: whoever answers first is named first. */
const disagree = ([a, b]: readonly [Server, Server], what: string) => expect.stringMatching(new RegExp(`^(${a.name} and ${b.name}|${b.name} and ${a.name}) disagree about ${what}$`));

describe("two real hours, from recorded answers", async () => {
  const tape = await openTape();
  const config = await loadConfig({});
  const [HORIZON, ANKR_HORIZON] = config.historyServers as [Server, Server];
  const [RPC, GATEWAY, ANKR_RPC] = config.eventServers as [Server, Server, Server];
  const SPARE = ANKR_RPC;

  /** 30 December 2026, midnight and 01:00 UTC. */
  const [FIRST, SECOND] = [499_608, 499_609];
  const CLOSED = (SECOND + 1) * HOUR_SECS;
  /** The keeper runs five and 35 minutes after every full hour. */
  const EARLY = CLOSED + 5 * MINUTE;
  const LATE = CLOSED + 35 * MINUTE;
  const token = { ...config.tokens[0]!, firstHour: FIRST };

  /** What a live run of the keeper saved for these hours. */
  const REAL = new Map<number, string>();
  for (const hour of [FIRST, SECOND]) REAL.set(hour, await readFile(join(FIXTURES, hourPath(token.folder, hour)), "utf8"));
  const real = (hour: number) => parseHour(REAL.get(hour)!);

  /** The files a run has to write for these hours, with other servers named if need be. */
  const filesOf = (hours: number[], servers: Partial<HourFile["servers"]> = {}) =>
    Object.fromEntries(hours.map((hour) => [hourPath("usdc", hour), formatHour({ ...real(hour), servers: { ...real(hour).servers, ...servers } })]));

  const isFeed = isAbout(token.feed.contract);
  const isToken = isAbout(token.contract);
  const asks = (server: Server, path: string) => (question: Question) => question.url.startsWith(server.url + path);
  const bothAsk = (path: string) => (question: Question) => asks(HORIZON, path)(question) || asks(ANKR_HORIZON, path)(question);

  interface Setup {
    now?: number;
    /** Hours saved before this run, with their real files or with others. */
    saved?: (number | [number, string])[];
    fault?: Fault;
    /** Whatever goes wrong, an hour may only ever give its real numbers or none. The rule of nine readings is the one exception. */
    numbersMayDiffer?: boolean;
  }
  async function run({ now = LATE, saved = [], fault = noFault, numbersMayDiffer = false }: Setup = {}): Promise<Run> {
    const texts = saved.map((entry) => (typeof entry === "number" ? ([entry, REAL.get(entry)!] as const) : entry));
    const result = await runAt(now, { servers: withFault(tape.servers, fault), config, token }, texts);
    for (const text of numbersMayDiffer ? [] : Object.values(result.files)) {
      const file = parseHour(text);
      const verdict = signalsFor(file, null);
      if (verdict.ok) expect(verdict).toEqual(signalsFor(real(file.hour), null));
    }
    return result;
  }
  const missing = (report: MeasureReport) => Object.fromEntries(report.missing.map(({ hour, why }) => [hour, why]));

  describe("when all is well", () => {
    it("are saved byte for byte as a live run saved them, on the very first run", async () => {
      const { report, files } = await run();
      expect(files).toEqual({ "usdc/2026-12-30/499608.json": REAL.get(FIRST), "usdc/2026-12-30/499609.json": REAL.get(SECOND) });
      expect(report).toEqual({ saved: [real(SECOND), real(FIRST)], missing: [], noted: 0, left: 0, behind: 0, needsPerson: [] });
    });

    it("are saved the same way five minutes after the second one closed, and at the last moment before the next one counts", async () => {
      for (const now of [EARLY, CLOSED + 2 * MINUTE, CLOSED + 62 * MINUTE - 1]) expect((await run({ now })).files).toEqual(filesOf([FIRST, SECOND]));
    });

    it("ask the first two servers of each kind and leave the spare one alone", async () => {
      const { asked } = await run();
      const wereAsked = [...config.historyServers, ...config.eventServers].filter((server) => asked.some((question) => isFor(server, question)));
      expect(wereAsked).toEqual([HORIZON, ANKR_HORIZON, RPC, GATEWAY]);
      // Nothing was asked twice.
      expect(new Set(asked.map(({ text }) => text)).size).toBe(asked.length);
      expect(asked).toHaveLength(22);
    });

    it("read only the new hour when the one before is saved, after a look at whether testnet is still the same", async () => {
      const { report, files, asked } = await run({ saved: [FIRST] });
      expect(files).toEqual(filesOf([SECOND]));
      expect(report).toEqual({ saved: [real(SECOND)], missing: [], noted: 0, left: 0, behind: 0, needsPerson: [] });
      expect(asked.slice(0, 2).map(({ url }) => url)).toEqual([`${HORIZON.url}/ledgers/6513747`, `${ANKR_HORIZON.url}/ledgers/6513747`]);
    });

    it("fill a gap when only the older hour is missing", async () => {
      const { report, files, asked } = await run({ saved: [SECOND] });
      expect(files).toEqual(filesOf([FIRST]));
      expect(report).toEqual({ saved: [real(FIRST)], missing: [], noted: 0, left: 0, behind: 0, needsPerson: [] });
      // The look at testnet is at the newest saved hour.
      expect(asked[0]!.url).toBe(`${HORIZON.url}/ledgers/6514467`);
    });

    it("leave a second run with nothing to do, and nothing to ask", async () => {
      const first = await run();
      const second = await run({ saved: first.report.saved.map((file): [number, string] => [file.hour, first.files[hourPath("usdc", file.hour)]!]) });
      expect(second.report).toEqual({ saved: [], missing: [], noted: 0, left: 0, behind: 0, needsPerson: [] });
      expect(second.files).toEqual({});
      expect(second.asked).toEqual([]);
    });
  });

  describe("when one server is down", () => {
    it.each([
      { server: HORIZON, servers: { history: [ANKR_HORIZON.name] } },
      { server: ANKR_HORIZON, servers: { history: [HORIZON.name] } },
      { server: RPC, servers: { events: [SPARE.name, GATEWAY.name] } },
      { server: GATEWAY, servers: { events: [SPARE.name, RPC.name] } },
      { server: SPARE, servers: {} },
    ])("get the same numbers without $server.url, and say who was asked", async ({ server, servers }) => {
      const { report, files, asked } = await run({ fault: down(server) });
      expect(files).toEqual(filesOf([FIRST, SECOND], servers));
      expect(report).toMatchObject({ missing: [], behind: 0, needsPerson: [] });
      // The spare server is needed only in the place of another event server.
      expect(asked.some((question) => isFor(SPARE, question))).toBe(server === RPC || server === GATEWAY);
    });

    it.each([
      ["one of each kind", [HORIZON, RPC], { history: [ANKR_HORIZON.name], events: [SPARE.name, GATEWAY.name] }],
      ["the first two event servers", [RPC, GATEWAY], { events: [SPARE.name] }],
      ["the first event server and the spare one", [RPC, SPARE], { events: [GATEWAY.name] }],
      ["the second event server and the spare one", [GATEWAY, SPARE], { events: [RPC.name] }],
      ["everything but one of each kind", [ANKR_HORIZON, GATEWAY, SPARE], { history: [HORIZON.name], events: [RPC.name] }],
    ])("still get the same numbers without %s", async (_name, servers, left) => {
      const { report, files } = await run({ fault: down(...servers) });
      expect(files).toEqual(filesOf([FIRST, SECOND], left));
      expect(report.missing).toEqual([]);
    });

    it("are saved as usual when every server fails once and answers the second time", async () => {
      const seen = new Set<string>();
      const once: Fault = (question, reply) => {
        const first = !seen.has(question.text);
        seen.add(question.text);
        return first ? NO_ANSWER : reply;
      };
      expect((await run({ now: EARLY, fault: once })).files).toEqual(filesOf([FIRST, SECOND]));
    });

    it("have the same bytes whichever event server answers first", async () => {
      for (const slow of [RPC, GATEWAY]) {
        let failures = 2;
        const { files, asked } = await run({ fault: (question, reply) => (isFor(slow, question) && failures-- > 0 ? NO_ANSWER : reply) });
        expect(files).toEqual(filesOf([FIRST, SECOND]));
        expect(asked.filter((question) => isFor(slow, question))).toHaveLength(4);
      }
    });

    it("wait for a second history server only while the hour has just closed", async () => {
      const fault = down(HORIZON);
      const { report, files } = await run({ now: EARLY, fault });
      expect(missing(report)).toEqual({ [SECOND]: "waiting for a second server until the next run: horizon-testnet.stellar.org could not be reached" });
      // The first hour closed more than an hour ago.
      expect(files).toEqual(filesOf([FIRST], { history: [ANKR_HORIZON.name] }));
      expect(report.behind).toBe(1);

      const waiting = await run({ now: CLOSED + 20 * MINUTE - 1, saved: [FIRST], fault });
      expect(waiting.files).toEqual({});
      const enough = await run({ now: CLOSED + 20 * MINUTE, saved: [FIRST], fault });
      expect(enough.files).toEqual(filesOf([SECOND], { history: [ANKR_HORIZON.name] }));
    });

    it("need no waiting when the spare event server takes over", async () => {
      expect((await run({ now: EARLY, fault: down(RPC) })).files).toEqual(filesOf([FIRST, SECOND], { events: [SPARE.name, GATEWAY.name] }));
    });

    it("wait when two of the three event servers are down", async () => {
      const { report } = await run({ now: EARLY, fault: down(RPC, SPARE) });
      expect(missing(report)[SECOND]).toBe("waiting for a second server until the next run: soroban-testnet.stellar.org could not be reached; rpc.ankr.com could not be reached");
    });

    it.each<[string, Fault]>([
      ["no history server is left", down(HORIZON, ANKR_HORIZON)],
      ["both history servers go down after they told the supply", (question, reply) => (bothAsk("/ledgers?")(question) ? NO_ANSWER : reply)],
    ])("are not saved when %s, and then no event server is asked", async (_name, fault) => {
      const { report, files, asked } = await run({ fault });
      const why = "horizon-testnet.stellar.org could not be reached; rpc.ankr.com could not be reached";
      expect(files).toEqual({});
      expect(report).toEqual({ saved: [], missing: [{ hour: SECOND, why }, { hour: FIRST, why }], noted: 0, left: 0, behind: null, needsPerson: [] });
      expect(asked.filter((question) => question.rpc !== null)).toEqual([]);
    });

    it("are not saved when no event server is left", async () => {
      const { report, files } = await run({ fault: down(RPC, GATEWAY, SPARE) });
      expect(files).toEqual({});
      expect(report).toMatchObject({ saved: [], behind: null, needsPerson: [] });
      expect(report.missing.map(({ hour }) => hour)).toEqual([SECOND, FIRST]);
      for (const { why } of report.missing) expect(why.split("; ").sort()).toEqual([SPARE, GATEWAY, RPC].map(({ name }) => `${name} could not be reached`));
    });
  });

  // The sixteen ways to break a source that were tried on the first trial reader. A server that is down alone is no longer one of
  // them: the other one is used and named, so those cases expect that instead.
  describe("with the faults the first trial reader was tested on", () => {
    const NO_NUMBERS = (good: number) => ({ ok: false, why: `only ${good} of 12 price readings are good, and 9 are needed` });
    const verdictOf = (result: Run, hour: number) => signalsFor(parseHour(result.files[hourPath("usdc", hour)]!), null);

    it("1. the feed is late and its last four prices never land", async () => {
      const result = await run({ fault: changing(isFeed, events((list) => list.filter((event) => stampOf(event) <= CLOSED - 20 * MINUTE))) });
      const kept = real(SECOND).price.readings.slice(0, 9);
      expect(parseHour(result.files[hourPath("usdc", SECOND)]!)).toEqual({ ...real(SECOND), price: { ...real(SECOND).price, readings: kept } });
      expect(verdictOf(result, SECOND)).toEqual(NO_NUMBERS(8));
      expect(result.files[hourPath("usdc", FIRST)]).toBe(REAL.get(FIRST));
    });

    it("1b. without three of its prices the hour still counts, with nearly the same price", async () => {
      const gone = [CLOSED - 25 * MINUTE, CLOSED - 15 * MINUTE, CLOSED];
      const result = await run({ saved: [FIRST], fault: changing(isFeed, events((list) => list.filter((event) => !gone.includes(stampOf(event))))), numbersMayDiffer: true });
      const verdict = verdictOf(result, SECOND);
      const whole = signalsFor(real(SECOND), null);
      if (!verdict.ok || !whole.ok) throw new Error("both have numbers");
      expect({ ...verdict.signals, peg_ratio: 0n, peg_ratio_p10: 0n }).toEqual({ ...whole.signals, peg_ratio: 0n, peg_ratio_p10: 0n });
      expect(Math.abs(Number(verdict.signals.peg_ratio - whole.signals.peg_ratio))).toBeLessThan(800);
    });

    it("2. every price lands three minutes after its stamp", async () => {
      const late = (event: FakeEvent) => ({ ...event, ledgerClosedAt: new Date((stampOf(event) + 180) * 1_000).toISOString() });
      const result = await run({ fault: changing(isFeed, events((list) => list.map(late))) });
      for (const hour of [FIRST, SECOND]) {
        expect(parseHour(result.files[hourPath("usdc", hour)]!).price.readings).toEqual([]);
        expect(verdictOf(result, hour)).toEqual(NO_NUMBERS(0));
      }
    });

    it("3. the feed is stuck and repeats one price under new stamps", async () => {
      const result = await run({ fault: changing(isFeed, events((list) => list.map((event) => ({ ...event, value: list[0]!.value })))) });
      for (const hour of [FIRST, SECOND]) {
        expect(new Set(parseHour(result.files[hourPath("usdc", hour)]!).price.readings.map(({ price }) => price)).size).toBe(1);
        expect(verdictOf(result, hour)).toEqual(NO_NUMBERS(0));
      }
    });

    it("4. updates arrive without the token in them", async () => {
      const result = await run({ fault: changing(isFeed, events((list) => list.map((event) => withPrices(event, (prices) => prices.filter(([name]) => name !== "USDC"))))) });
      for (const hour of [FIRST, SECOND]) expect(verdictOf(result, hour)).toEqual(NO_NUMBERS(0));
    });

    it("5. the list of updates is empty, with no error", async () => {
      const result = await run({ fault: changing(isFeed, events(() => [])) });
      for (const hour of [FIRST, SECOND]) expect(verdictOf(result, hour)).toEqual(NO_NUMBERS(0));
    });

    it("6. one event server misses one mint", async () => {
      const without = (ledger: number) => changing((question) => isToken(question) && isFor(GATEWAY, question), events((list) => list.filter((event) => event.ledger !== ledger)));
      const why = disagree([RPC, GATEWAY], "issuing and redeeming");
      // In the second hour, or after it: both supplies are worked back through it.
      for (const ledger of [6_514_147, 6_515_035]) {
        const { report, files } = await run({ fault: without(ledger) });
        expect(files).toEqual({});
        expect(missing(report)).toEqual({ [FIRST]: why, [SECOND]: why });
      }
      // In the first hour: the second one does not depend on it.
      const { report, files } = await run({ fault: without(6_513_581) });
      expect(files).toEqual(filesOf([SECOND]));
      expect(missing(report)).toEqual({ [FIRST]: why });
    });

    /** An event server that got no further than this ledger. */
    const stoppedAt = (ledger: number) => (body: any) => {
      const list = (body.result.events as FakeEvent[]).filter((event) => event.ledger <= ledger);
      return { ...body, result: { events: list, latestLedger: ledger, cursor: `${((BigInt(ledger + 1) << 32n) - 1n).toString().padStart(19, "0")}-4294967295` } };
    };

    it("7. the event servers have not reached the end of the hour", async () => {
      const last = real(SECOND).ledgers.last;
      const all = await run({ fault: changing((question) => question.rpc !== null, stoppedAt(last - 100)) });
      expect(all.files).toEqual({});
      expect(missing(all.report)[SECOND]!.split("; ").sort()).toEqual([SPARE, GATEWAY, RPC].map(({ name }) => `${name} has not reached the end of the hour yet`));

      const one = await run({ fault: changing((question) => isFor(RPC, question), stoppedAt(last - 100)) });
      expect(one.files).toEqual(filesOf([FIRST, SECOND], { events: [SPARE.name, GATEWAY.name] }));
    });

    it("8. an event server puts an error into a normal answer", async () => {
      const refuse = () => ({ jsonrpc: "2.0", id: 1, error: { code: -32_600, message: "startLedger must be within the ledger range" } });
      const all = await run({ fault: changing((question) => question.rpc !== null, refuse) });
      expect(all.files).toEqual({});
      expect(missing(all.report)[SECOND]!.split("; ").sort()).toEqual([SPARE, GATEWAY, RPC].map(({ name }) => `${name} refused getEvents: startLedger must be within the ledger range`));

      const one = await run({ fault: changing((question) => isFor(GATEWAY, question), refuse) });
      expect(one.files).toEqual(filesOf([FIRST, SECOND], { events: [SPARE.name, RPC.name] }));
    });

    it("9. a history server has not reached the end of the hour", async () => {
      const slow = (body: any) => ({ ...body, history_latest_ledger_closed_at: new Date((CLOSED + 119) * 1_000).toISOString() });
      const both = await run({ saved: [FIRST], fault: changing((question) => /\/$/.test(question.url), slow) });
      expect(both.files).toEqual({});
      const why = "horizon-testnet.stellar.org has not reached the end of the hour yet; rpc.ankr.com has not reached the end of the hour yet";
      expect(missing(both.report)).toEqual({ [SECOND]: why });

      const one = await run({ saved: [FIRST], fault: changing((question) => question.url === `${HORIZON.url}/`, slow) });
      expect(one.files).toEqual(filesOf([SECOND], { history: [ANKR_HORIZON.name] }));
    });

    it("10. the supply is from before the hour closed", async () => {
      const old = (which: (question: Question) => boolean, latestLedger: number): Fault => (question, reply: Reply) => (which(question) ? { ...reply, latestLedger } : reply);
      const last = real(SECOND).ledgers.last;
      const why = "a supply figure is from before the hour closed";
      for (const which of [bothAsk("/assets"), asks(ANKR_HORIZON, "/assets"), asks(HORIZON, "/assets")]) {
        const { report, files } = await run({ saved: [FIRST], fault: old(which, last - 1) });
        expect(files).toEqual({});
        expect(missing(report)).toEqual({ [SECOND]: why });
      }
    });

    it("11. the token is missing from a history server", async () => {
      const empty = () => ({ _embedded: { records: [] } });
      const both = await run({ fault: changing(bothAsk("/assets"), empty) });
      expect(both.files).toEqual({});
      const why = "horizon-testnet.stellar.org gave an answer about the supply that could not be read; rpc.ankr.com gave an answer about the supply that could not be read";
      expect(missing(both.report)).toEqual({ [FIRST]: why, [SECOND]: why });

      const one = await run({ fault: changing(asks(ANKR_HORIZON, "/assets"), empty) });
      expect(one.files).toEqual(filesOf([FIRST, SECOND], { history: [HORIZON.name] }));
    });

    it("12. a history server does not know the pool", async () => {
      const unknown: Fault = (question, reply) => (asks(ANKR_HORIZON, "/liquidity_pools")(question) ? { status: 404, body: { status: 404 } } : reply);
      expect((await run({ fault: unknown })).files).toEqual(filesOf([FIRST, SECOND], { history: [HORIZON.name] }));
      const early = await run({ now: EARLY, saved: [FIRST], fault: unknown });
      expect(early.files).toEqual({});
      expect(missing(early.report)).toEqual({ [SECOND]: "waiting for a second server until the next run: rpc.ankr.com gave an answer about the pool that could not be read" });
    });

    it.each([0, 1])("13. the two history servers show different reserves, on side %i of the pool", async (side) => {
      const other = (body: any) => {
        const list = structuredClone(body._embedded.records);
        for (const { liquidity_pool: pool } of list) if (pool) pool.reserves[side].amount = "1.0000000";
        return { _embedded: { records: list } };
      };
      const { report, files } = await run({ fault: changing(asks(ANKR_HORIZON, "/liquidity_pools"), other) });
      expect(files).toEqual({});
      const why = "horizon-testnet.stellar.org and rpc.ankr.com disagree about the pool";
      expect(missing(report)).toEqual({ [FIRST]: why, [SECOND]: why });
    });

    it("14. a ledger saved earlier has another hash", async () => {
      const wiped = formatHour({ ...real(FIRST), ledgers: { ...real(FIRST).ledgers, last_hash: "0".repeat(64) } });
      const { report, files, asked } = await run({ saved: [[FIRST, wiped]] });
      expect(files).toEqual({});
      expect(missing(report)).toEqual({});
      expect(report.needsPerson).toHaveLength(1);
      expect(asked).toHaveLength(2);
    });

    it("15. it is asked twenty seconds after the hour closed", async () => {
      const { report, files, asked } = await run({ now: CLOSED + 20, saved: [FIRST] });
      expect({ files, asked, report }).toEqual({ files: {}, asked: [], report: { saved: [], missing: [], noted: 0, left: 0, behind: 0, needsPerson: [] } });
      expect((await run({ now: CLOSED + 119, saved: [FIRST] })).asked).toEqual([]);
      expect((await run({ now: CLOSED + 120, saved: [FIRST] })).files).toEqual(filesOf([SECOND]));
    });

    it("16. the supply does not follow from the hour before", async () => {
      const { files } = await run({ saved: [FIRST] });
      const file = parseHour(files[hourPath("usdc", SECOND)]!);
      const follows = BigInt(file.supply) - BigInt(file.flows.issued) + BigInt(file.flows.redeemed);
      expect(follows).toBe(BigInt(real(FIRST).supply));
      expect(signalsFor(file, follows).ok).toBe(true);
      // Half a percent of the supply is the limit, in either direction.
      const limit = (BigInt(file.supply) * 50n) / 10_000n;
      for (const off of [limit, -limit]) expect(signalsFor(file, follows + off).ok).toBe(true);
      for (const off of [limit + 1n, -limit - 1n]) {
        expect(signalsFor(file, follows + off)).toEqual({ ok: false, why: "the supply moved by more than 0.5% with no issuing or redeeming to explain it" });
      }
    });
  });

  describe("when two servers disagree", () => {
    it("about one price, only the hours it belongs to are left out, and the spare server is not asked to decide", async () => {
      const other = (stamp: number) => otherPrice(GATEWAY, token.feed, (time) => time === stamp);
      const why = disagree([RPC, GATEWAY], "the price");
      const inside = await run({ fault: other(CLOSED - 300) });
      expect(missing(inside.report)).toEqual({ [SECOND]: why });
      expect(inside.files).toEqual(filesOf([FIRST]));
      expect(inside.notes).toEqual({ "usdc/2026-12-30/499609.disagreed": `${missing(inside.report)[SECOND]}\n` });
      expect(inside.asked.some((question) => isFor(SPARE, question))).toBe(false);
      // A price at the full hour is in the files of both hours.
      expect(missing((await run({ fault: other(CLOSED - HOUR_SECS) })).report)).toEqual({ [FIRST]: why, [SECOND]: why });
      // One after the last hour is in none of them.
      expect((await run({ fault: other(CLOSED + 300) })).files).toEqual(filesOf([FIRST, SECOND]));
    });

    it.each([
      ["the hour's ledgers", "/ledgers?", (body: any) => ({ _embedded: { records: body._embedded.records.map((row: any) => ({ ...row, hash: "1".repeat(64) })) } })],
      ["the issuer's settings", "/accounts", (body: any) => ({ _embedded: { records: body._embedded.records.map((row: any, i: number) => (i === 0 ? { ...row, type: "account_flags_updated" } : row)) } })],
      ["the supply", "/assets", (body: any) => ({ _embedded: { records: [{ ...body._embedded.records[0], contracts_amount: "11855397.4741659" }] } })],
    ])("about %s, nothing is saved", async (what, path, change) => {
      const { report, files, notes } = await run({ saved: [FIRST], fault: changing(asks(ANKR_HORIZON, path), change) });
      expect(files).toEqual({});
      const why = `horizon-testnet.stellar.org and rpc.ankr.com disagree about ${what}`;
      expect(missing(report)).toEqual({ [SECOND]: why });
      expect(notes).toEqual({ "usdc/2026-12-30/499609.disagreed": `${why}\n` });
    });
  });

  describe("when no event server gives a field of its events", () => {
    const lacking = (field: string) => changing((question) => question.rpc !== null, events((list) => list.map((event) => ({ ...event, [field]: undefined }))));

    // Dropping such events would save both hours for good, with nothing issued in them.
    it.each(["ledger", "id"])("nothing is saved without their %s", async (field) => {
      expect((await run({ fault: lacking(field), numbersMayDiffer: true })).files).toEqual({});
    });

    it.each(["topic", "value", "ledgerClosedAt"])("nothing is saved without their %s", async (field) => {
      const { report, files } = await run({ fault: lacking(field) });
      expect(files).toEqual({});
      const problems = [SPARE, GATEWAY, RPC].map(({ name }) => `${name} gave an answer about the price that could not be read`);
      expect(report.missing.map(({ why }) => why.split("; ").sort())).toEqual([problems, problems]);
    });
  });

  describe("when testnet was wiped", () => {
    /** A saved hour whose ledgers no server has, as after a wipe. The recorded answers to the question about it are real. */
    const gone = formatHour({ ...real(FIRST), ledgers: { first: 99_999_998, last: 99_999_999, last_hash: "0".repeat(64) } });

    it("say so, read nothing and ask for a person", async () => {
      const { report, files, asked } = await run({ saved: [[FIRST, gone]] });
      expect(files).toEqual({});
      expect(report).toEqual({ saved: [], missing: [], noted: 0, left: 0, behind: 1, needsPerson: [WIPED] });
      expect(asked.map(({ url }) => url).sort()).toEqual([`${HORIZON.url}/`, `${HORIZON.url}/ledgers/99999999`, `${ANKR_HORIZON.url}/`, `${ANKR_HORIZON.url}/ledgers/99999999`].sort());
    });

    it("believe one server when the other cannot be reached", async () => {
      for (const server of [HORIZON, ANKR_HORIZON]) expect((await run({ saved: [[FIRST, gone]], fault: down(server) })).report.needsPerson).toEqual([WIPED]);
    });

    it("go on as usual when one server still has the saved ledger", async () => {
      for (const server of [HORIZON, ANKR_HORIZON]) {
        const { report, files } = await run({ saved: [FIRST], fault: changing(asks(server, "/ledgers/6513747"), () => ({ hash: "0".repeat(64) })) });
        expect(report.needsPerson).toEqual([]);
        expect(files).toEqual(filesOf([SECOND]));
      }
    });

    it("go on as usual when no server can tell", async () => {
      const noSavedLedger: Fault = (question, reply) => (question.url.endsWith("/ledgers/6513747") ? { status: 410, body: { status: 410 } } : reply);
      const { report, files } = await run({ saved: [FIRST], fault: noSavedLedger });
      expect(report.needsPerson).toEqual([]);
      expect(files).toEqual(filesOf([SECOND]));
    });

    it("do not look at hours from before the wipe", async () => {
      const before = formatHour({ ...parseHour(gone), hour: FIRST - 1, starts: "2026-12-29T23:00:00Z", price: { ...real(FIRST).price, readings: [] } });
      const { report, files } = await run({ saved: [[FIRST - 1, before]] });
      expect(files).toEqual(filesOf([FIRST, SECOND]));
      expect(report).toMatchObject({ behind: 0, needsPerson: [] });
      // Nothing from this testnet was ever saved, so there is no hour to be behind.
      expect((await run({ saved: [[FIRST - 1, before]], fault: down(HORIZON, ANKR_HORIZON) })).report.behind).toBeNull();
    });
  });
});

describe("hours of a made-up testnet", () => {
  const FIRST = TOKEN.firstHour;
  const config = { historyServers: [HISTORY_A, HISTORY_B], eventServers: [EVENTS_A, EVENTS_B, EVENTS_SPARE] };
  const newest = (has: Pick<History, "ledgers">) => has.ledgers.at(-1)!;

  function placesOf(net: Testnet, { fault = noFault, historyB = {} }: { fault?: Fault; historyB?: Partial<History> } = {}): Places {
    const told = { events: net.events, oldest: net.history.ledgers[0]!.sequence, latest: newest(net.history).sequence };
    const servers = network(
      [HISTORY_A, historyServer(HISTORY_A, net.history)],
      // Its supply is from fourteen minutes earlier, before the last mint. Both have to come out the same for each hour.
      [HISTORY_B, historyServer(HISTORY_B, { ...net.history, asset: net.assetAfter(newest(net.history).sequence - 170), ...historyB })],
      ...config.eventServers.map((server): [Server, Servers] => [server, eventServer(told)]),
    );
    return { servers: withFault(servers, fault), config, token: TOKEN };
  }

  const filesOf = (net: Testnet, hours: number[], servers: Partial<HourFile["servers"]> = {}) =>
    Object.fromEntries(hours.map((hour) => [hourPath(TOKEN.folder, hour), net.file(hour, servers)]));
  const saved = (net: Testnet, hours: number[]) => hours.map((hour): [number, string] => [hour, net.file(hour)]);
  const newestFirst = (hours: number[]) => [...hours].sort((a, b) => b - a);
  const late = (net: Testnet) => net.closed + 35 * MINUTE;

  it("are saved with the amounts of each one, however many hours were read together", async () => {
    const net = testnet(4);
    const { report, files } = await runAt(late(net), placesOf(net), []);
    expect(files).toEqual(filesOf(net, net.hours));
    expect(report).toMatchObject({ missing: [], left: 0, behind: 0, needsPerson: [] });
    expect(report.saved.map(({ hour }) => hour)).toEqual(newestFirst(net.hours));
    // The made-up hours differ in everything a file can hold.
    const file = (i: number) => parseHour(net.file(FIRST + i));
    expect(file(0).flows).toEqual({ issued: "10000000050", redeemed: "3000000000", clawed_back: "0", clawbacks: 0, freezes: 0, issuer_flag_changes: 0 });
    expect(file(1).flows).toEqual({ issued: "10000000051", redeemed: "3000000001", clawed_back: "70000000", clawbacks: 1, freezes: 0, issuer_flag_changes: 2 });
    expect(file(2).flows).toEqual({ issued: "10000000052", redeemed: "3000000002", clawed_back: "0", clawbacks: 0, freezes: 1, issuer_flag_changes: 0 });
    expect(file(0).supply).toBe("400007000000050");
    expect(file(1).supply).toBe("400013930000100");
  });

  it("are read 12 at a time when more are due: the newest ones first, and in the second half of an hour the oldest", async () => {
    const net = testnet(26);
    const first = await runAt(net.closed + 5 * MINUTE, placesOf(net), []);
    expect(first.files).toEqual(filesOf(net, net.hours.slice(14)));
    expect(first.report).toMatchObject({ missing: [], left: 14, behind: 0, needsPerson: [] });
    expect(first.report.saved.map(({ hour }) => hour)).toEqual(newestFirst(net.hours.slice(14)));

    // The newest hour that is still missing comes along, whatever else is read.
    const second = await runAt(late(net), placesOf(net), saved(net, net.hours.slice(14)));
    const [oldest, newest] = [net.hours.slice(0, 11), net.hours.slice(13, 14)];
    expect(second.files).toEqual(filesOf(net, [...oldest, ...newest]));
    expect(second.report).toMatchObject({ missing: [], left: 2, behind: 0, needsPerson: [] });
    expect(second.report.saved.map(({ hour }) => hour)).toEqual(newestFirst([...oldest, ...newest]));

    const third = await runAt(late(net), placesOf(net), saved(net, [...net.hours.slice(0, 11), ...net.hours.slice(13)]));
    expect(third.files).toEqual(filesOf(net, net.hours.slice(11, 13)));
    expect(third.report).toMatchObject({ missing: [], left: 0, behind: 0 });
  });

  it.each([
    { due: 12, left: 0 },
    { due: 13, left: 1 },
  ])("leave $left for the next run when $due are due", async ({ due, left }) => {
    const net = testnet(due);
    const { report } = await runAt(late(net), placesOf(net), []);
    expect([report.saved.length, report.left]).toEqual([12, left]);
  });

  it.each([
    ["first", 5, (hours: number[]) => hours.slice(8)],
    ["second", 35, (hours: number[]) => [...hours.slice(1, 12), ...hours.slice(19)]],
  ])("all come from two servers in a full run in the %s half of an hour, even if one of them takes four seconds for each answer", async (_half, minute, read) => {
    const net = testnet(20);
    vi.useFakeTimers({ toFake: ["Date"] });
    const slow: Fault = (question, reply) => {
      if (isFor(HISTORY_B, question)) vi.setSystemTime(Date.now() + 4_000);
      return reply;
    };
    const { report, files } = await runAt(net.closed + minute * MINUTE, placesOf(net, { fault: slow }), saved(net, net.hours.slice(0, 1)));
    expect(files).toEqual(filesOf(net, read(net.hours)));
    expect(report).toMatchObject({ missing: [], left: 7 });
  });

  it("are filled in wherever there is a gap", async () => {
    const net = testnet(6);
    const have = [FIRST, FIRST + 2, FIRST + 3];
    const { report, files } = await runAt(late(net), placesOf(net), saved(net, have));
    expect(files).toEqual(filesOf(net, [FIRST + 1, FIRST + 4, FIRST + 5]));
    expect(report.saved.map(({ hour }) => hour)).toEqual([FIRST + 5, FIRST + 4, FIRST + 1]);
    expect(report).toMatchObject({ missing: [], left: 0, behind: 0 });
  });

  it("begin with a look at whether testnet still has the newest saved one, and at no other", async () => {
    const net = testnet(6);
    const { asked } = await runAt(late(net), placesOf(net), saved(net, [FIRST + 3, FIRST, FIRST + 2]));
    const { last } = parseHour(net.file(FIRST + 3)).ledgers;
    const looks = [HISTORY_A, HISTORY_B].map((server) => `${server.url}/ledgers/${last}`);
    expect(asked.slice(0, 2).map(({ url }) => url)).toEqual(looks);
    expect(asked.map(({ url }) => url).filter((url) => /\/ledgers\/\d+$/.test(url))).toEqual(looks);
  });

  it("are not asked for from any earlier than the oldest one that is due", async () => {
    const net = testnet(6);
    const { asked } = await runAt(late(net), placesOf(net), saved(net, net.hours.slice(0, 4)));
    const starts = asked.filter(({ rpc }) => rpc !== null).map(({ rpc }) => rpc!.params.startLedger);
    expect(starts).toEqual([1, 2, 3, 4].map(() => parseHour(net.file(FIRST + 4)).ledgers.first));
  });

  /** A server that answers so many questions and is then down. */
  function dyingAfter(server: Server, answers: number): Fault {
    let left = answers;
    return (question, reply) => (isFor(server, question) && left-- <= 0 ? NO_ANSWER : reply);
  }

  it("are kept from a history server that goes down halfway, and the other one gives the rest", async () => {
    const net = testnet(6);
    // Two questions, then four for the newest hour and three for each one before it.
    const { report, files } = await runAt(late(net), placesOf(net, { fault: dyingAfter(HISTORY_A, 2 + 4 + 3 + 3 + 1) }), []);
    expect(files).toEqual({ ...filesOf(net, net.hours.slice(3)), ...filesOf(net, net.hours.slice(0, 3), { history: [HISTORY_B.name] }) });
    expect(report.missing).toEqual([]);
  });

  it("are kept when both history servers go down halfway, up to where the longer one got", async () => {
    const net = testnet(6);
    const [a, b] = [dyingAfter(HISTORY_A, 2 + 4 + 3), dyingAfter(HISTORY_B, 2 + 4 + 3 + 3)];
    const fault: Fault = (question, reply) => (a(question, reply) === NO_ANSWER || b(question, reply) === NO_ANSWER ? NO_ANSWER : reply);
    const { report, files } = await runAt(late(net), placesOf(net, { fault }), []);
    expect(files).toEqual({ ...filesOf(net, net.hours.slice(4)), ...filesOf(net, [FIRST + 3], { history: [HISTORY_B.name] }) });
    const why = "history-a.example could not be reached; history-b.example could not be reached";
    expect(report.missing).toEqual([FIRST + 2, FIRST + 1, FIRST].map((hour) => ({ hour, why })));
    expect(report.behind).toBe(0);
  });

  it("do not hold up the older ones when no history server gives a usable answer about one of them", async () => {
    const net = testnet(5);
    const bad = FIRST + 2;
    const afterIt = cursorBefore(parseHour(net.file(bad)).ledgers.last + 1);
    const fault = changing(({ url }) => url.includes("/liquidity_pools") && url.endsWith(`&cursor=${afterIt}`), () => ({}));
    const { report, files } = await runAt(late(net), placesOf(net, { fault }), []);
    expect(files).toEqual(filesOf(net, net.hours.filter((hour) => hour !== bad)));
    const why = [HISTORY_A, HISTORY_B].map(({ name }) => `${name} gave an answer about the pool that could not be read`).join("; ");
    expect(report.missing).toEqual([{ hour: bad, why }]);
  });

  it("are not taken from one of two servers that disagreed about them, however often the other one is down later", async () => {
    const net = testnet(2);
    const hour = FIRST + 1;
    const wrong = changing(
      (question) => question.url.startsWith(`${HISTORY_B.url}/liquidity_pools`),
      (body) => ({ _embedded: { records: body._embedded.records.map((row: any) => ({ ...row, liquidity_pool: { ...row.liquidity_pool, reserves: reserves("1.0000000", "1.0000000") } })) } }),
    );
    const wrongAndAlone: Fault = (question, reply) => (isFor(HISTORY_A, question) ? NO_ANSWER : wrong(question, reply));
    const wrongWithOneEventServer: Fault = (question, reply) => ([EVENTS_B, EVENTS_SPARE].some((server) => isFor(server, question)) ? NO_ANSWER : wrong(question, reply));
    const at = (now: number, fault: Fault, noted: number[]) => runAt(now, placesOf(net, { fault }), saved(net, [FIRST]), noted);

    // Also when the hour could not be saved anyway, because there is only one event server.
    for (const fault of [wrong, wrongWithOneEventServer]) {
      const first = await at(net.closed + 5 * MINUTE, fault, []);
      expect(first.files).toEqual({});
      expect(first.notes).toEqual({ [hourPath(TOKEN.folder, hour, ".disagreed")]: `${HISTORY_A.name} and ${HISTORY_B.name} disagree about the pool\n` });
    }

    for (const now of [late(net), net.closed + 5 * HOUR_SECS]) {
      const later = await at(now, wrongAndAlone, [hour]);
      expect([later.files, later.notes]).toEqual([{}, {}]);
      expect(later.report.missing.find((missing) => missing.hour === hour)?.why).toBe("two servers disagreed about it before, so one alone is not enough: history-a.example could not be reached");
    }
    // Without the note the wrong one would have been believed.
    expect(Object.keys((await at(late(net), wrongAndAlone, [])).files)).toEqual([hourPath(TOKEN.folder, hour)]);

    // They still disagree, which is known by now. Once they agree, the hour is saved like any other.
    expect((await at(late(net), wrong, [hour])).notes).toEqual({});
    expect((await at(late(net), noFault, [hour])).files).toEqual(filesOf(net, [hour]));
  });

  describe("when no second server ever answers", () => {
    const [ONE_HISTORY, ONE_EVENTS] = [{ history: [HISTORY_A.name] }, { events: [EVENTS_B.name] }];
    const warning = (kind: string, name: string) =>
      `For the last 24 saved hours only one ${kind} server answered (${name}), so nothing checked what it said. If the other one is gone for good, put a new one into services/keeper/src/config.ts.`;
    const [HISTORY_WARNING, EVENTS_WARNING] = [warning("history", HISTORY_A.name), warning("event", EVENTS_B.name)];

    /** The last run of 26 hours, when each of the 25 before was saved from the servers that `servers` names. */
    async function lastOf26(servers: (i: number) => Partial<HourFile["servers"]>, have = 25): Promise<Run> {
      const net = testnet(26);
      const hours = net.hours.slice(25 - have, 25).map((hour, i): [number, string] => [hour, net.file(hour, servers(25 - have + i))]);
      const { report, ...rest } = await runAt(late(net), { ...placesOf(net), token: { ...TOKEN, firstHour: net.hours[25 - have]! } }, hours);
      expect(rest.files).toEqual(filesOf(net, net.hours.slice(25)));
      return { report, ...rest };
    }

    it.each<[string, (i: number) => Partial<HourFile["servers"]>, string[]]>([
      ["history", () => ONE_HISTORY, [HISTORY_WARNING]],
      ["events", () => ONE_EVENTS, [EVENTS_WARNING]],
      ["both kinds", () => ({ ...ONE_HISTORY, ...ONE_EVENTS }), [HISTORY_WARNING, EVENTS_WARNING]],
      ["history, sometimes the one and sometimes the other", (i) => ({ history: [i % 2 ? HISTORY_A.name : HISTORY_B.name] }), [warning("history", `${HISTORY_A.name} or ${HISTORY_B.name}`)]],
      ["history, and it answered before that", (i) => (i === 0 ? {} : ONE_HISTORY), [HISTORY_WARNING]],
    ])("ask for a person after a day of %s, and go on", async (_, servers, needsPerson) => {
      expect((await lastOf26(servers)).report.needsPerson).toEqual(needsPerson);
    });

    it.each([1, 13, 24])("ask for nobody when it answered once in that day (%i)", async (once) => {
      expect((await lastOf26((i) => (i === once ? {} : { ...ONE_HISTORY, ...ONE_EVENTS }))).report.needsPerson).toEqual([]);
    });

    it("ask for nobody before a whole day is saved", async () => {
      expect((await lastOf26(() => ONE_HISTORY, 23)).report.needsPerson).toEqual([]);
      expect((await lastOf26(() => ONE_HISTORY, 24)).report.needsPerson).toEqual([HISTORY_WARNING]);
    });
  });

  it("count how far behind the newest saved one is, whether or not it was saved in this run", async () => {
    const net = testnet(4);
    const nothing = await runAt(late(net), placesOf(net, { fault: down(HISTORY_A, HISTORY_B) }), saved(net, [FIRST]));
    expect(nothing.report).toMatchObject({ saved: [], behind: 3 });

    // The servers disagree about the two newest hours, and the gap before the saved one can be filled.
    const fault = otherPrice(EVENTS_B, TOKEN.feed, (stamp) => stamp > (FIRST + 2) * HOUR_SECS);
    const { report, files } = await runAt(late(net), placesOf(net, { fault }), saved(net, [FIRST + 1]));
    expect(files).toEqual(filesOf(net, [FIRST]));
    expect(report.missing).toEqual([FIRST + 3, FIRST + 2].map((hour) => ({ hour, why: disagree([EVENTS_A, EVENTS_B], "the price") })));
    expect(report.behind).toBe(2);
  });

  it("are none when the first one is still to come", async () => {
    const net = testnet(1);
    const { report, asked } = await runAt(net.closed, placesOf(net), []);
    expect(report).toEqual({ saved: [], missing: [], noted: 0, left: 0, behind: null, needsPerson: [] });
    expect(asked).toEqual([]);
  });

  it("are not saved when no ledger closed in them", async () => {
    const start = FIRST * HOUR_SECS;
    const before = steadyLedgers(9_000_000, start - HOUR_SECS, start - 5);
    const ledgers = [...before, ...steadyLedgers(9_000_000 + before.length, start + HOUR_SECS + 5, start + HOUR_SECS + 35 * MINUTE)];
    const made = testnet(1);
    const history = { ...made.history, ledgers, poolEffects: made.history.poolEffects.map((effect) => ({ ...effect, ledger: 9_000_001 })), asset: made.assetAfter(newest({ ledgers }).sequence) };
    const net = { ...made, events: [], history };
    const { report, files } = await runAt(late(net), placesOf(net, { historyB: { asset: history.asset } }), []);
    expect(files).toEqual({});
    expect(report.missing).toEqual([{ hour: FIRST, why: "Not a valid saved hour: ledgers end before they begin." }]);
  });

  // After a wipe the servers do not all follow at the same moment, and the old network had far higher ledgers.
  it("are read from the other history server while one still shows the testnet from before a wipe", async () => {
    const net = testnet(3);
    const old = steadyLedgers(60_000_000, net.closed - 40 * HOUR_SECS, net.closed - 30 * HOUR_SECS);
    const places = placesOf(net, { historyB: { ledgers: old, asset: net.assetAfter(newest({ ledgers: old }).sequence) } });
    const { report, files } = await runAt(late(net), places, []);
    expect(files).toEqual(filesOf(net, net.hours, { history: [HISTORY_A.name] }));
    expect(report).toMatchObject({ missing: [], behind: 0, needsPerson: [] });
  });

  // It says that it does not have the saved ledger, like a server of a network that started again.
  it("are not taken for wiped because one history server is far behind while the other is down", async () => {
    const net = testnet(3);
    const behind = net.history.ledgers.filter(({ closedAt }) => closedAt < (FIRST + 1) * HOUR_SECS + 30 * MINUTE);
    const places = placesOf(net, { fault: down(HISTORY_A), historyB: { ledgers: behind } });
    const { report } = await runAt(late(net), places, saved(net, [FIRST, FIRST + 1]));
    expect(report.needsPerson).toEqual([]);
  });

  it("are never written over", async () => {
    const net = testnet(2);
    const out = await newFolder();
    await writeHourText(out, TOKEN.folder, FIRST, "an older text\n");
    const { http } = connect(placesOf(net).servers);
    await expect(measureToken(http, config, TOKEN, { data: join(out, "data"), out }, late(net))).rejects.toMatchObject({ code: "EEXIST" });
    expect((await filesIn(out))[hourPath(TOKEN.folder, FIRST)]).toBe("an older text\n");
  });

  it("are still read when the newest saved one was changed afterwards, and a person is told", async () => {
    const net = testnet(2);
    const changed = net.file(FIRST).replace('"clawbacks": 0', '"clawbacks":  0');
    const { report, files } = await runAt(late(net), placesOf(net), [[FIRST, changed]]);
    expect(files).toEqual(filesOf(net, [FIRST + 1]));
    expect(report).toMatchObject({
      behind: 0,
      needsPerson: [`The saved file for hour ${FIRST} was changed: Not a valid saved hour: the file is not laid out the exact way it was saved.`],
    });
  });

  it("are not taken for up to date because of a file from an hour that is still to come", async () => {
    const net = testnet(2);
    const { report, files } = await runAt(late(net), placesOf(net, { fault: down(HISTORY_A, HISTORY_B) }), [...saved(net, [FIRST]), [FIRST + 30, "{}"]]);
    expect(files).toEqual({});
    expect(report).toMatchObject({ behind: 1, needsPerson: [] });
  });

  describe("do not hide a fault of the program itself", () => {
    const net = testnet(2);
    const mistake = new RangeError("our own mistake");
    async function runWith(change: (http: Http) => Partial<Http>, have: number[] = []) {
      const { http } = connect(placesOf(net).servers);
      const folder = await newFolder();
      for (const [hour, text] of saved(net, have)) await writeHourText(folder, TOKEN.folder, hour, text);
      return measureToken({ ...http, ...change(http) }, config, TOKEN, { data: folder, out: join(folder, "out") }, late(net));
    }

    it("while it looks at a saved ledger", async () => {
      const get = (http: Http): Http["get"] => (server, path) => (path.startsWith("/ledgers/") ? Promise.reject(mistake) : http.get(server, path));
      await expect(runWith((http) => ({ get: get(http) }), [FIRST])).rejects.toBe(mistake);
    });

    it("while it reads events", async () => {
      await expect(runWith(() => ({ rpc: () => Promise.reject(mistake) }))).rejects.toBe(mistake);
    });
  });
});
