import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatHour, parseHour, type Signals } from "@sylox/recompute";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokenSource } from "./config.js";
import { WIPED } from "./history.js";
import { MAX_FEE_PER_POST, MAX_SPEND_PER_RUN, messageOf, postToken, xlm, type PostReport } from "./post.js";
import { writeHourText } from "./store.js";
import { CODE, ContractModel, TOKEN, hourText, numbersOf, supplyAfter } from "./testing/contract-model.js";

const NEWEST = 499_700;
/** Five minutes after the newest hour closed, when the first run of an hour starts. */
const NOW = (NEWEST + 1) * 3600 + 300;
const HALF_HOUR = 1800;
const XLM = 10_000_000n;

let dir: string;
let contract: ContractModel;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-post-"));
  contract = new ContractModel(NOW);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

interface Choices {
  trial?: boolean;
  /** The newest ledger of the server that is posted through. */
  latestLedger?: number;
  token?: TokenSource;
  clock?: () => number;
}
/** The made-up hours have a ledger every five seconds since 1970. */
const ledgerNow = () => Math.floor(contract.now / 5);
const run = ({ trial = false, latestLedger = ledgerNow(), token = TOKEN, clock = () => contract.now }: Choices = {}) =>
  postToken(contract, token, dir, clock, { trial, latestLedger });
const saveText = (hour: number, text: string) => writeHourText(dir, TOKEN.folder, hour, text);
const range = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, i) => first + i);
const sha256 = (text: string) => new Uint8Array(createHash("sha256").update(text, "utf8").digest());

async function save(...hours: number[]): Promise<void> {
  for (const hour of hours) await saveText(hour, hourText(hour));
}

/** Everything the contract holds, oldest first, without the time it was posted at. */
const holdings = (from = contract) =>
  [...from.held]
    .sort(([a], [b]) => a - b)
    .map(([hour, { posted_at: _, ...numbers }]) => ({ hour, ...numbers }));

const NOTHING: PostReport = { posting: true, posted: [], withoutNumbers: [], trial: null, behind: null, left: 0, problem: null, needsPerson: [] };
const hoursIn = (report: PostReport) => report.posted.map((post) => post.hour);

/** Hours that the keeper saved and posted before a test starts. Some tests saved them already. */
async function alreadyPosted(...hours: number[]): Promise<void> {
  for (const hour of hours) {
    await save(hour).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    alreadyPostedFrom(hourText(hour), hour);
  }
}
function alreadyPostedFrom(text: string, hour: number): void {
  contract.put(hour, numbersOf(text, null), sha256(text));
}

describe("the model of the contract", () => {
  const good = numbersOf(hourText(NEWEST), null);
  const closes = (NEWEST + 1) * 3600;
  const MOST = (2n ** 127n - 1n) / XLM;

  it.each([
    ["the second it closes", closes, null],
    ["one second before it closes", closes - 1, CODE.wrongHour],
    ["72 hours after it closed", closes + 72 * 3600, null],
    ["one second later than that", closes + 72 * 3600 + 1, CODE.wrongHour],
  ])("takes an hour by its time: %s", (_, now, code) => {
    contract.now = now;
    expect(contract.refusal(NEWEST, good)).toBe(code);
  });

  it.each<[string, Partial<Signals>, number | null]>([
    ["a price of zero", { peg_ratio: 0n, peg_ratio_p10: 0n }, null],
    ["a price below zero", { peg_ratio: -1n, peg_ratio_p10: -1n }, CODE.badNumbers],
    ["a price of 2", { peg_ratio: 20_000_000n }, null],
    ["a price just above 2", { peg_ratio: 20_000_001n }, CODE.badNumbers],
    ["a low price equal to the price", { peg_ratio: 5n, peg_ratio_p10: 5n }, null],
    ["a low price above the price", { peg_ratio: 5n, peg_ratio_p10: 6n }, CODE.badNumbers],
    ["a low price below zero", { peg_ratio_p10: -1n }, CODE.badNumbers],
    ["nothing to sell to", { liquidity_2pct: 0n }, null],
    ["less than nothing to sell to", { liquidity_2pct: -1n }, CODE.badNumbers],
    ["the most there can be to sell to", { liquidity_2pct: MOST }, null],
    ["more than that to sell to", { liquidity_2pct: MOST + 1n }, CODE.badNumbers],
    ["no supply", { supply: 0n }, null],
    ["a supply below zero", { supply: -1n }, CODE.badNumbers],
    ["the largest supply", { supply: MOST }, null],
    ["a supply above that", { supply: MOST + 1n }, CODE.badNumbers],
  ])("takes an hour by its numbers: %s", (_, change, code) => {
    expect(contract.refusal(NEWEST, { ...good, ...change })).toBe(code);
  });

  it.each([
    // 30,000 to 30,300 is exactly 100.
    [30_000n, 30_300n, 100, null],
    [30_000n, 30_300n, 101, null],
    [30_000n, 30_300n, 99, null],
    [30_000n, 30_300n, 102, CODE.badNumbers],
    [30_000n, 30_300n, 98, CODE.badNumbers],
    // One less than 30,000 is a third of a hundredth of a percent, and the contract rounds that to 0 and not down to -1.
    [30_000n, 29_999n, 1, null],
    [30_000n, 29_999n, -1, null],
    [30_000n, 29_999n, -2, CODE.badNumbers],
    // Nothing to compare with.
    [0n, 5n, 12_345, null],
    [null, 5n, 12_345, null],
  ])("compares the supply with the hour before: %s to %s, posted as %s", (before, supply, change, code) => {
    if (before !== null) contract.put(NEWEST - 1, { ...good, supply: before }, sha256(""));
    expect(contract.refusal(NEWEST, { ...good, supply, supply_change_bps: change })).toBe(code);
  });

  it("refuses for each other reason, in the order the contract looks", async () => {
    const refusal = () => contract.refusal(NEWEST, { ...good, supply: -1n });
    expect(refusal()).toBe(CODE.badNumbers);
    contract.inPieces.add(NEWEST);
    expect(refusal()).toBe(CODE.postedInPieces);
    await alreadyPosted(NEWEST);
    expect(refusal()).toBe(CODE.alreadyPosted);
    contract.now = NOW - 3600;
    expect(refusal()).toBe(CODE.wrongHour);
    contract.followsToken = false;
    expect(refusal()).toBe(CODE.unknownToken);
    contract.keeperIsActive = false;
    expect(refusal()).toBe(CODE.keeperNotActive);
  });

  it("takes an overturned hour again, which is why the keeper has to be careful", async () => {
    await alreadyPosted(NEWEST);
    contract.overturn(NEWEST);
    expect(contract.refusal(NEWEST, good)).toBe(null);
  });

  it("remembers the last 240 hours it holds", async () => {
    await alreadyPosted(NEWEST - 240, NEWEST - 239, NEWEST);
    expect([...(await contract.postedHours()).keys()].sort()).toEqual([NEWEST - 239, NEWEST]);
  });
});

describe("which hours are posted", () => {
  it("does nothing when nothing was ever saved", async () => {
    expect(await run()).toEqual(NOTHING);
    expect(contract.tried).toEqual([]);
  });

  it("does nothing when the contract has every saved hour", async () => {
    await save(NEWEST - 1, NEWEST);
    await alreadyPosted(NEWEST - 1, NEWEST);
    expect(await run()).toEqual({ ...NOTHING, behind: 0 });
    expect(contract.tried).toEqual([]);
  });

  it("posts the one hour that is due, with exactly the numbers of its file", async () => {
    // Worked out by hand: 6 prices of 1.0001 and 6 of 0.9999, and 0.4% more supply than the hour before.
    const start = NEWEST * 3600;
    const prices = ["99980000000000", ...Array.from({ length: 12 }, (_, i) => (i % 2 ? "99990000000000" : "100010000000000"))];
    const plain = parseHour(hourText(NEWEST));
    const text = formatHour({
      ...plain,
      price: { ...plain.price, readings: prices.map((price, i) => ({ stamp: start + i * 300, price, landed: start + i * 300 + 40 })) },
      pool: { ...plain.pool, token_reserve: "50000000000000" },
      flows: { issued: "30000000000", redeemed: "10000000000", clawed_back: "5000000000", clawbacks: 1, freezes: 2, issuer_flag_changes: 3 },
      supply: "10000000000000",
    });
    await saveText(NEWEST, text);
    const before = hourText(NEWEST - 1, { supply: 9_960_000_000_000n });
    await saveText(NEWEST - 1, before);
    alreadyPostedFrom(before, NEWEST - 1);

    const signals: Signals = {
      peg_ratio: 10_000_000n,
      peg_ratio_p10: 9_999_000n,
      liquidity_2pct: 507_627_227_610n,
      redemption_net: -20_000_000_000n,
      supply: 10_000_000_000_000n,
      supply_change_bps: 40,
      issuer_actions: { auth_revocations: 2, clawback_amount: 5_000_000_000n, clawbacks: 1, flag_changes: 3 },
    };
    expect(await run()).toEqual({ ...NOTHING, posted: [{ hour: NEWEST, signals, cost: 1_200_000n }], behind: 0 });
    expect(contract.held.get(NEWEST)).toEqual({
      ...signals,
      epoch: 499_700n,
      inputs_hash: sha256(text),
      endpoint: { tag: "Unknown", values: undefined },
      posted_at: BigInt(NOW),
      poster: "keeper",
    });
    expect(contract.sent).toEqual([NEWEST]);
  });

  it.each([
    ["119 seconds after it closed, when its last price can still land", 119, []],
    ["120 seconds after it closed", 120, [NEWEST]],
    ["with two minutes left of its 72 hours", 72 * 3600 - 120, [NEWEST]],
    ["with one second less than that", 72 * 3600 - 119, []],
  ])("posts an hour only while there is time: %s", async (_, sinceClosing, hours) => {
    await save(NEWEST);
    contract.now = (NEWEST + 1) * 3600 + sinceClosing;
    expect(hoursIn(await run())).toEqual(hours);
    expect(contract.tried).toEqual(hours);
  });

  it("posts nothing from before the token's first hour", async () => {
    await save(...range(NEWEST - 3, NEWEST));
    const report = await run({ token: { ...TOKEN, firstHour: NEWEST - 1 } });
    expect(hoursIn(report)).toEqual([NEWEST - 1, NEWEST]);
  });
});

describe("catching up", () => {
  it("posts 36 hours over three runs, oldest first and each one once", async () => {
    await save(...range(NEWEST - 35, NEWEST));

    const first = await run();
    expect(hoursIn(first)).toEqual(range(NEWEST - 35, NEWEST - 24));
    expect(first).toMatchObject({ behind: 24, left: 24 });

    contract.now += HALF_HOUR;
    const second = await run();
    expect(hoursIn(second)).toEqual(range(NEWEST - 23, NEWEST - 12));
    expect(second).toMatchObject({ behind: 12, left: 12 });

    // An hour later one more hour has closed and was saved.
    contract.now += HALF_HOUR;
    await save(NEWEST + 1);
    const third = await run();
    expect(hoursIn(third)).toEqual(range(NEWEST - 11, NEWEST));
    expect(third).toMatchObject({ behind: 1, left: 1 });

    contract.now += HALF_HOUR;
    const fourth = await run();
    expect(hoursIn(fourth)).toEqual([NEWEST + 1]);
    expect(fourth).toMatchObject({ behind: 0, left: 0 });

    expect(contract.sent).toEqual(range(NEWEST - 35, NEWEST + 1));
    for (const report of [first, second, third, fourth]) {
      expect(report).toMatchObject({ withoutNumbers: [], problem: null, needsPerson: [] });
    }
  });

  it("ends with the same numbers when the newest hours were saved first", async () => {
    const all = range(NEWEST - 35, NEWEST);
    for (const part of [range(NEWEST - 11, NEWEST), range(NEWEST - 23, NEWEST - 12), range(NEWEST - 35, NEWEST - 24)]) {
      await save(...part);
      const report = await run();
      // Within one run the oldest still goes first.
      expect(hoursIn(report)).toEqual(part);
      expect(report).toMatchObject({ behind: 0, problem: null, needsPerson: [] });
    }
    const newestFirst = holdings();
    expect(newestFirst.map(({ hour }) => hour)).toEqual(all);

    contract = new ContractModel(NOW);
    for (let i = 0; i < 3; i++) await run();
    expect(holdings()).toEqual(newestFirst);
  });

  it("measures the supply against the hour posted just before in the same run", async () => {
    // 0.2% of this supply has no issuing behind it: 49 against the hour before, and 29 within the hour itself.
    const text = hourText(NEWEST, { supply: 1_017_000_000_000_000n });
    await save(NEWEST - 1);
    await saveText(NEWEST, text);
    const report = await run();
    expect(report.posted.map(({ signals }) => signals.supply_change_bps)).toEqual([29, 49]);
    expect(contract.held.get(NEWEST)?.supply_change_bps).toBe(49);
  });

  it("goes past a gap, and fills it later without touching what was posted after it", async () => {
    await save(NEWEST - 3, NEWEST - 2);
    await saveText(NEWEST, hourText(NEWEST, { supply: 1_017_000_000_000_000n }));
    expect(await run()).toMatchObject({ behind: 0, problem: null, needsPerson: [], withoutNumbers: [] });
    expect(contract.sent).toEqual([NEWEST - 3, NEWEST - 2, NEWEST]);
    // Without the hour before, the change is the hour's own issuing.
    expect(contract.held.get(NEWEST)?.supply_change_bps).toBe(29);
    const before = contract.held.get(NEWEST);

    await save(NEWEST - 1);
    contract.now += HALF_HOUR;
    expect(hoursIn(await run())).toEqual([NEWEST - 1]);
    expect(contract.held.get(NEWEST - 1)).toMatchObject(numbersOf(hourText(NEWEST - 1), supplyAfter(NEWEST - 2)));
    expect(contract.held.get(NEWEST)).toBe(before);
    expect(contract.sent).toEqual([NEWEST - 3, NEWEST - 2, NEWEST, NEWEST - 1]);
  });

  it("posts every hour once when two runs overlap", async () => {
    await save(...range(NEWEST - 5, NEWEST));
    const reports = await Promise.all([run(), run()]);
    expect(holdings().map(({ hour }) => hour)).toEqual(range(NEWEST - 5, NEWEST));
    for (const report of reports) expect(report).toMatchObject({ problem: null, needsPerson: [] });
    const both = holdings();

    contract = new ContractModel(NOW);
    await run();
    expect(both).toEqual(holdings());
  });

  // A run posts 12 hours at most. Hours without numbers must not count toward that, or a bad half day would hold up the next three days.
  it("still posts the newest hours after half a day without prices", async () => {
    for (const hour of range(NEWEST - 13, NEWEST - 2)) await saveText(hour, hourText(hour, { prices: 0 }));
    await save(NEWEST - 1, NEWEST);
    expect(hoursIn(await run())).toEqual([NEWEST - 1, NEWEST]);
  });

  it("posts the newest hours when fewer hours than one run can take have no numbers", async () => {
    for (const hour of range(NEWEST - 11, NEWEST - 1)) await saveText(hour, hourText(hour, { prices: 0 }));
    await save(NEWEST);
    const report = await run();
    expect(hoursIn(report)).toEqual([NEWEST]);
    expect(report.withoutNumbers).toHaveLength(11);
  });
});

describe("saved hours that must not be posted", () => {
  it("leaves out an hour with 8 good prices, posts one with 9, and goes on", async () => {
    await saveText(NEWEST - 2, hourText(NEWEST - 2, { prices: 8 }));
    await saveText(NEWEST - 1, hourText(NEWEST - 1, { prices: 9 }));
    await save(NEWEST);
    const report = await run();
    expect(report).toMatchObject({
      withoutNumbers: [{ hour: NEWEST - 2, why: "only 8 of 12 price readings are good, and 9 are needed" }],
      behind: 0,
      problem: null,
      needsPerson: [],
    });
    expect(hoursIn(report)).toEqual([NEWEST - 1, NEWEST]);
    expect(contract.tried).toEqual([NEWEST - 1, NEWEST]);
  });

  it("leaves out an hour whose supply moved with nothing to explain it, and measures the next one by itself", async () => {
    // 1% more than the hour before, where 0.5% is allowed.
    const jumped = supplyAfter(NEWEST - 1) + supplyAfter(NEWEST - 1) / 100n;
    await alreadyPosted(NEWEST - 2);
    await saveText(NEWEST - 1, hourText(NEWEST - 1, { supply: jumped }));
    await save(NEWEST);
    const report = await run();
    expect(report.withoutNumbers).toEqual([
      { hour: NEWEST - 1, why: "the supply moved by more than 0.5% with no issuing or redeeming to explain it" },
    ]);
    expect(hoursIn(report)).toEqual([NEWEST]);
  });

  const text = hourText(NEWEST - 1);
  it.each([
    ["another layout", JSON.stringify(JSON.parse(text)), "the file is not laid out the exact way it was saved"],
    ["one space more at the end", `${text} `, "the file is not laid out the exact way it was saved"],
    ["the end cut off", text.slice(0, -40), "the file is not JSON"],
    ["nothing in it", "", "the file is not JSON"],
    ["a field taken out", text.replace(/^ {2}"supply": .*\n/m, ""), "the file is missing supply"],
    ["a supply that is not a whole number", text.replace(/"supply": "\d/, '"supply": "-1'), "supply is not written the expected way"],
    ["another network", text.replace('"testnet"', '"public"'), "network is not testnet"],
  ])("tells a person about a file that somebody changed, and goes on: %s", async (_, changed, problem) => {
    expect(changed).not.toBe(text);
    await save(NEWEST - 2, NEWEST);
    await saveText(NEWEST - 1, changed);
    const report = await run();
    expect(report.needsPerson).toEqual([`The saved file for hour ${NEWEST - 1} was changed: Not a valid saved hour: ${problem}.`]);
    expect(report).toMatchObject({ behind: 0, problem: null, withoutNumbers: [] });
    expect(contract.tried).toEqual([NEWEST - 2, NEWEST]);
  });

  it("never posts a file that holds another hour", async () => {
    await saveText(NEWEST, hourText(NEWEST - 1));
    await run();
    expect(contract.sent).toEqual([]);
  });

  it("never posts a file that is about another token", async () => {
    await saveText(NEWEST, hourText(NEWEST, { token: { ...TOKEN, asset: `EURC:G${"E".repeat(55)}`, contract: `C${"E".repeat(55)}` } }));
    await run();
    expect(contract.sent).toEqual([]);
  });

  it("goes on when a file lies in the folder of another day", async () => {
    await mkdir(join(dir, TOKEN.folder, "2027-01-01"), { recursive: true });
    await writeFile(join(dir, TOKEN.folder, "2027-01-01", `${NEWEST - 1}.json`), hourText(NEWEST - 1));
    await save(NEWEST);
    expect(hoursIn(await run())).toEqual([NEWEST]);
  });

  it("never posts an hour again after it lost a dispute", async () => {
    await save(...range(NEWEST - 2, NEWEST));
    await alreadyPosted(NEWEST - 1);
    contract.overturn(NEWEST - 1);
    for (let i = 0; i < 3; i++) {
      expect((await run()).needsPerson).toEqual([
        `Hour ${NEWEST - 1} was posted before and lost a dispute, so its numbers have to be looked at first.`,
      ]);
    }
    expect(contract.tried).toEqual([NEWEST - 2, NEWEST]);
    expect(contract.held.has(NEWEST - 1)).toBe(false);
  });
});

describe("numbers in the contract that are not ours", () => {
  /** Makes the contract hold this hour with something else than our file for it gives. */
  function posted(hour: number, change: Partial<Signals>): void {
    contract.put(hour, { ...numbersOf(hourText(hour), null), ...change }, sha256("not our file"));
  }
  const warning = (which: string) =>
    `The contract holds numbers for ${which} that are not in our files. Somebody else may be posting with the keeper's key, so nothing was posted.`;
  const issuerActions = (change: Partial<Signals["issuer_actions"]>) => ({ issuer_actions: { auth_revocations: 0, clawback_amount: 0n, clawbacks: 0, flag_changes: 0, ...change } });

  it.each<[string, Partial<Signals>]>([
    ["the price", { peg_ratio: 1n }],
    ["what can be sold", { liquidity_2pct: 1n }],
    ["what was redeemed", { redemption_net: 1n }],
    ["the supply", { supply: 1n }],
    ["what the issuer took back", issuerActions({ clawback_amount: 1n })],
    ["the number of holders that the issuer froze", issuerActions({ auth_revocations: 1 })],
  ])("stop all posting, and a person is told, when only %s differs", async (_, change) => {
    await save(...range(NEWEST - 2, NEWEST));
    posted(NEWEST - 1, change);
    expect(await run()).toEqual({ ...NOTHING, needsPerson: [warning(`hour ${NEWEST - 1}`)] });
    expect(contract.tried).toEqual([]);
  });

  it("are counted, and the newest of them is named", async () => {
    await save(...range(NEWEST - 6, NEWEST));
    for (const hour of [NEWEST - 1, NEWEST - 5, NEWEST - 3]) posted(hour, { supply: 1n });
    expect((await run()).needsPerson).toEqual([warning(`3 hours, up to hour ${NEWEST - 1}`)]);
  });

  it("do not count as posted, so that emails still go out", async () => {
    await save(...range(NEWEST - 6, NEWEST));
    await alreadyPosted(NEWEST - 5);
    posted(NEWEST, { supply: 1n });
    expect(await run()).toEqual({ ...NOTHING, behind: 5, needsPerson: [warning(`hour ${NEWEST}`)] });
  });

  // Somebody who tries the keeper reads hours again that it posted before. Their supply can come out a little lower, because the
  // servers stop counting what lies in a contract that nobody used for long.
  it("are not looked for in a trial, which posts nothing", async () => {
    await save(NEWEST - 1, NEWEST);
    posted(NEWEST - 1, { supply: numbersOf(hourText(NEWEST - 1), null).supply + 1_000_000n });
    expect(await run({ trial: true })).toEqual({ ...NOTHING, posting: false, trial: { hour: NEWEST, maxFee: 3_000_000n }, behind: 1 });
    // Posting for real stops.
    expect((await run()).needsPerson).toEqual([warning(`hour ${NEWEST - 1}`)]);
    expect(contract.sent).toEqual([]);
  });

  it("are also those for an hour that our file gives no numbers for", async () => {
    await saveText(NEWEST - 1, hourText(NEWEST - 1, { prices: 8 }));
    await save(NEWEST);
    posted(NEWEST - 1, {});
    expect((await run()).needsPerson).toEqual([warning(`hour ${NEWEST - 1}`)]);
    expect(contract.tried).toEqual([]);
  });

  it("are found although the hour got too old to be posted", async () => {
    await save(NEWEST - 80, NEWEST);
    posted(NEWEST - 80, { supply: 1n });
    expect((await run()).needsPerson).toEqual([warning(`hour ${NEWEST - 80}`)]);
  });

  it("are also those for an hour we never saved, whatever they are", async () => {
    await save(NEWEST - 3, NEWEST);
    posted(NEWEST - 2, {});
    expect(await run()).toEqual({ ...NOTHING, needsPerson: [warning(`hour ${NEWEST - 2}`)] });
    // Even when we never saved any.
    await rm(join(dir, TOKEN.folder), { recursive: true });
    expect(await run()).toEqual({ ...NOTHING, needsPerson: [warning(`hour ${NEWEST - 2}`)] });
    expect(contract.tried).toEqual([]);
  });

  it("stop posting for as long as the contract shows them, however many hours are saved since", async () => {
    const wrong = NEWEST - 238;
    await save(...range(NEWEST - 239, NEWEST - 1));
    posted(wrong, { supply: 1n });
    expect((await run()).needsPerson).toEqual([warning(`hour ${wrong}`)]);
    // An hour later it is in the oldest place, and after one more the contract no longer shows it.
    await save(NEWEST);
    contract.now += 3600;
    expect((await run()).needsPerson).toEqual([warning(`hour ${wrong}`)]);
    await alreadyPosted(wrong + 240);
    contract.now += 3600;
    expect((await run()).needsPerson).toEqual([]);
  });

  it("are not our own ones from before a long break in which hours were still saved", async () => {
    // The contract shows an hour until another one takes its place, however long that is.
    const longAgo = NEWEST - 24 * 20;
    await save(...range(0, 19).map((days) => NEWEST - 24 * days));
    await alreadyPosted(longAgo);
    const report = await run();
    expect(hoursIn(report)).toEqual([NEWEST - 48, NEWEST - 24, NEWEST]);
    expect(report).toMatchObject({ behind: 0, problem: null, needsPerson: [] });
    // One of ours next to one that is not: only that one is named.
    posted(longAgo + 1, {});
    expect((await run()).needsPerson).toEqual([warning(`hour ${longAgo + 1}`)]);
  });

  it("do not matter before the first hour", async () => {
    await save(NEWEST - 4, NEWEST - 2, NEWEST);
    posted(NEWEST - 4, { supply: 1n });
    posted(NEWEST - 3, {});
    const report = await run({ token: { ...TOKEN, firstHour: NEWEST - 2 } });
    expect(hoursIn(report)).toEqual([NEWEST - 2, NEWEST]);
    expect(report).toMatchObject({ behind: 0, problem: null, needsPerson: [] });
  });

  it("are not those whose change in supply was measured against another hour", async () => {
    // The hour before was posted later than this one, so the contract never saw it at that time.
    await save(...range(NEWEST - 2, NEWEST));
    posted(NEWEST - 1, { supply_change_bps: 77 });
    expect(await run()).toMatchObject({ behind: 0, problem: null, needsPerson: [] });
    expect(contract.sent).toEqual([NEWEST - 2, NEWEST]);
  });

  it("cannot be told from ours once our own file was changed: a person is told about that, and posting goes on", async () => {
    alreadyPostedFrom(hourText(NEWEST - 1), NEWEST - 1);
    await saveText(NEWEST - 1, `${hourText(NEWEST - 1)} `);
    await save(NEWEST);
    const report = await run();
    expect(hoursIn(report)).toEqual([NEWEST]);
    expect(report).toMatchObject({
      behind: 0,
      problem: null,
      needsPerson: [`The saved file for hour ${NEWEST - 1} was changed: Not a valid saved hour: the file is not laid out the exact way it was saved.`],
    });
  });
});

describe("hours from before testnet was wiped", () => {
  const lastLedgerOf = (hour: number) => parseHour(hourText(hour)).ledgers.last;
  /** Where a testnet that was started again would be after a few hours. */
  const STARTED_AGAIN = 5_000;

  it.each([false, true])("are never posted to the new contract, and a person is told (trial: %s)", async (trial) => {
    await save(...range(NEWEST - 5, NEWEST));
    expect(await run({ trial, latestLedger: STARTED_AGAIN })).toEqual({ ...NOTHING, posting: !trial, needsPerson: [WIPED] });
    expect(contract.tried).toEqual([]);
  });

  it("are those that ended with a ledger the server does not have yet", async () => {
    await save(NEWEST - 1, NEWEST);
    expect(await run({ latestLedger: lastLedgerOf(NEWEST - 1) - 1 })).toEqual({ ...NOTHING, needsPerson: [WIPED] });
    const report = await run({ latestLedger: lastLedgerOf(NEWEST - 1) });
    expect(hoursIn(report)).toEqual([NEWEST - 1]);
    expect(report.needsPerson).toEqual([WIPED]);
  });

  it("are no reason to call somebody when there is nothing to post", async () => {
    await alreadyPosted(NEWEST - 3);
    expect(await run({ latestLedger: STARTED_AGAIN })).toEqual({ ...NOTHING, behind: 3 });
  });

  it("are also found when the first file was changed", async () => {
    await saveText(NEWEST - 1, "{}");
    await save(NEWEST);
    const { needsPerson } = await run({ latestLedger: STARTED_AGAIN });
    expect(needsPerson).toEqual([expect.stringContaining(`The saved file for hour ${NEWEST - 1} was changed: `), WIPED]);
    expect(contract.tried).toEqual([]);
  });
});

describe("an hour the contract refuses", () => {
  it.each([
    [4, "the contract is paused", true],
    [100, "the contract does not follow this token", true],
    [101, "the contract does not accept hours from this account", true],
    [103, "the contract says it was posted before, and does not show it", false],
    [104, "the contract did not accept its numbers", false],
    [115, "it was already posted in five-minute pieces", false],
    [5, "the contract refused it with error 5", true],
    [105, "the contract refused it with error 105", true],
    [999, "the contract refused it with error 999", true],
  ])("with code %i: %s", async (code, why, stops) => {
    await save(...range(NEWEST - 2, NEWEST));
    contract.refusedAnyway.set(NEWEST - 1, code);
    const report = await run();
    expect(report.needsPerson).toEqual([`Hour ${NEWEST - 1} was refused: ${why}.`]);
    expect(report).toMatchObject({ behind: stops ? 2 : 0, problem: null, withoutNumbers: [] });
    expect(contract.tried).toEqual(stops ? [NEWEST - 2, NEWEST - 1] : range(NEWEST - 2, NEWEST));
    expect(contract.sent).toEqual(stops ? [NEWEST - 2] : [NEWEST - 2, NEWEST]);
  });

  it("because it got too old in the meantime needs nothing from anybody", async () => {
    await save(...range(NEWEST - 2, NEWEST));
    contract.refusedAnyway.set(NEWEST - 1, 102);
    const report = await run();
    expect(report).toMatchObject({ behind: 0, problem: null, needsPerson: [], withoutNumbers: [] });
    expect(hoursIn(report)).toEqual([NEWEST - 2, NEWEST]);
    expect(contract.sent).toEqual([NEWEST - 2, NEWEST]);
  });

  it("because it was erased, when that cannot be made sure of: leaves it to the next run", async () => {
    await save(...range(NEWEST - 2, NEWEST));
    contract.refusedAnyway.set(NEWEST - 1, 103);
    const { postedHours } = contract;
    vi.spyOn(contract, "postedHours")
      .mockImplementationOnce(postedHours.bind(contract))
      .mockRejectedValueOnce(new Error("the server did not answer in time"));
    const report = await run();
    expect(report).toMatchObject({ behind: 0, problem: null, needsPerson: [] });
    expect(contract.sent).toEqual([NEWEST - 2, NEWEST]);
  });

  it("because this account may not post: says so once and sends nothing", async () => {
    await save(...range(NEWEST - 9, NEWEST));
    contract.keeperIsActive = false;
    const report = await run();
    expect(report.needsPerson).toEqual([`Hour ${NEWEST - 9} was refused: the contract does not accept hours from this account.`]);
    expect(contract.tried).toEqual([NEWEST - 9]);
    expect(contract.sent).toEqual([]);
  });

  it("because the contract does not know the token: says so once and sends nothing", async () => {
    await save(...range(NEWEST - 9, NEWEST));
    contract.followsToken = false;
    const report = await run();
    expect(report.needsPerson).toEqual([`Hour ${NEWEST - 9} was refused: the contract does not follow this token.`]);
    expect(contract.sent).toEqual([]);
  });

  it("because it got too old: goes on when the ledger's clock is ahead of ours", async () => {
    const oldest = NEWEST - 71;
    await save(oldest, NEWEST);
    // The ledger says that the oldest hour closed 72 hours and 1 second ago.
    contract.now = (oldest + 1) * 3600 + 72 * 3600 + 1;
    const report = await run({ clock: () => contract.now - 180 });
    expect(contract.tried).toEqual([oldest, NEWEST]);
    expect(contract.sent).toEqual([NEWEST]);
    expect(report).toMatchObject({ problem: null, needsPerson: [] });
  });

  it("because somebody else posted it while we were busy: goes on", async () => {
    await save(...range(NEWEST - 1, NEWEST));
    vi.spyOn(contract, "wasOverturned").mockImplementationOnce(async (hour) => {
      await alreadyPosted(hour);
      return false;
    });
    const report = await run();
    expect(contract.tried).toEqual([NEWEST - 1, NEWEST]);
    expect(contract.sent).toEqual([NEWEST]);
    expect(report).toMatchObject({ behind: 0, problem: null, needsPerson: [] });
  });

  it("because somebody else posted the hour before with another supply: sends nothing", async () => {
    await save(NEWEST);
    vi.spyOn(contract, "wasOverturned").mockImplementationOnce(async (hour) => {
      contract.put(hour - 1, { ...numbersOf(hourText(hour - 1), null), supply: supplyAfter(hour - 1) / 2n }, sha256("other"));
      return false;
    });
    expect((await run()).needsPerson).toEqual([`Hour ${NEWEST} was refused: the contract did not accept its numbers.`]);
    expect(contract.sent).toEqual([]);
  });
});

describe("an answer that gets lost", () => {
  const [lost, next] = [NEWEST - 1, NEWEST] as const;
  const hangUp = () => Promise.reject(new Error("socket hang up"));

  beforeEach(() => save(lost, next));

  it("after the hour was posted: counts it, at the most it could have cost, and never sends it again", async () => {
    contract.deliver = async (post, hour) => {
      const cost = post();
      return hour === lost ? hangUp() : cost;
    };
    const report = await run();
    expect(report.posted.map(({ hour, cost }) => [hour, cost])).toEqual([
      [lost, 3_000_000n],
      [next, 1_200_000n],
    ]);
    expect(report).toMatchObject({ behind: 0, problem: null, needsPerson: [] });

    contract.now += HALF_HOUR;
    expect(await run()).toEqual({ ...NOTHING, behind: 0 });
    expect(contract.sent).toEqual([lost, next]);
  });

  it("before the hour was posted: stops, and the next run sends it again", async () => {
    contract.deliver = hangUp;
    const report = await run();
    expect(report).toEqual({ ...NOTHING, problem: `hour ${lost} was sent and the contract does not have it: socket hang up` });
    expect(contract.sent).toEqual([lost]);

    contract.deliver = async (post) => post();
    contract.now += HALF_HOUR;
    expect(hoursIn(await run())).toEqual([lost, next]);
    expect(contract.sent).toEqual([lost, lost, next]);
  });

  it("while the hour is still on its way: the next run finds it and does not send it again", async () => {
    let arrive = (): unknown => undefined;
    contract.deliver = (post) => {
      arrive = post;
      return hangUp();
    };
    expect((await run()).problem).toBe(`hour ${lost} was sent and the contract does not have it: socket hang up`);
    arrive();

    contract.deliver = async (post) => post();
    contract.now += HALF_HOUR;
    expect(hoursIn(await run())).toEqual([next]);
    expect(contract.sent).toEqual([lost, next]);
  });

  it("stops when sending seems to work and the contract still has nothing", async () => {
    contract.deliver = async () => 1_200_000n;
    expect((await run()).problem).toBe(`hour ${lost} was sent and the contract does not have it: no reason was given`);
    expect(contract.sent).toEqual([lost]);
  });

  it("gives the reason when the SDK throws a server's answer that is not an Error", async () => {
    contract.deliver = () => Promise.reject({ code: -32603, message: "internal error" });
    expect((await run()).problem).toBe(`hour ${lost} was sent and the contract does not have it: internal error`);
  });

  const ours = numbersOf(hourText(lost), supplyAfter(lost - 1));
  const otherActions = { ...ours, issuer_actions: { ...ours.issuer_actions, clawbacks: 7 } };
  it.each<[string, Signals, string]>([
    ["peg_ratio", { ...ours, peg_ratio: 1n }, hourText(lost)],
    ["supply_change_bps", { ...ours, supply_change_bps: ours.supply_change_bps + 1 }, hourText(lost)],
    ["clawbacks", otherActions, hourText(lost)],
    ["inputs_hash", ours, "another file"],
    ["supply, clawbacks, inputs_hash", { ...otherActions, supply: 1n }, "another file"],
  ])("tells a person and stops when the contract holds something else than we sent: %s", async (names, theirs, file) => {
    await alreadyPosted(NEWEST - 2);
    contract.deliver = async (post, hour) => {
      contract.put(hour, theirs, sha256(file));
      return post();
    };
    expect(await run()).toEqual({
      ...NOTHING,
      behind: 2,
      needsPerson: [`The contract holds other numbers for hour ${lost} than we sent: ${names}.`],
    });
    expect(contract.sent).toEqual([lost]);
  });

  it("counts an hour that somebody else posted first with exactly our numbers", async () => {
    contract.deliver = async (post, hour) => {
      if (hour === lost) await alreadyPosted(hour);
      return post();
    };
    const report = await run();
    expect(hoursIn(report)).toEqual([lost, next]);
    expect(report).toMatchObject({ behind: 0, problem: null, needsPerson: [] });
    expect(contract.sent).toEqual([lost, next]);
  });
});

describe("spending", () => {
  /** Gives each hour, oldest first, the price at its place in the list. */
  function prices(...list: { most: bigint; charged?: bigint }[]): number[] {
    const hours = range(NEWEST - list.length + 1, NEWEST);
    contract.price = (hour) => {
      const { most, charged = most } = list[hours.indexOf(hour)]!;
      return { most, charged };
    };
    return hours;
  }
  const MOST = 50n * XLM;

  it("has the limits the owner chose", () => {
    expect(MAX_FEE_PER_POST).toBe(500_000_000n);
    expect(MAX_SPEND_PER_RUN).toBe(1_000_000_000n);
  });

  it("takes an hour that can cost exactly 50 XLM", async () => {
    await save(...prices({ most: MOST }));
    expect(hoursIn(await run())).toEqual([NEWEST]);
    expect(contract.paid).toBe(500_000_000n);
  });

  it("lets an hour wait that can cost the smallest bit more, and does not try the ones after it", async () => {
    await save(...prices({ most: MOST + 1n, charged: 1n }, { most: 1n }));
    expect(await run()).toEqual({ ...NOTHING, problem: `hour ${NEWEST - 1} could cost up to 50.0000001 XLM, and the limit is 50.00` });
    expect(contract.tried).toEqual([NEWEST - 1]);
    expect(contract.sent).toEqual([]);
  });

  it("spends exactly 100 XLM in a run, and not the smallest bit more", async () => {
    await save(...prices({ most: MOST }, { most: MOST }, { most: 1n }));
    const report = await run();
    expect(hoursIn(report)).toEqual([NEWEST - 2, NEWEST - 1]);
    expect(report.problem).toBe("this run reached its limit of 100.00 XLM");
    expect(contract.paid).toBe(1_000_000_000n);
    expect(contract.sent).toEqual([NEWEST - 2, NEWEST - 1]);
  });

  it("stops before an hour that could take the run just over 100 XLM, and does not look for a cheaper one", async () => {
    await save(...prices({ most: MOST }, { most: 1n }, { most: MOST, charged: 1n }, { most: 1n }));
    const report = await run();
    expect(hoursIn(report)).toEqual([NEWEST - 3, NEWEST - 2]);
    expect(report.problem).toBe("this run reached its limit of 100.00 XLM");
    expect(contract.paid).toBe(500_000_001n);
    expect(contract.tried).toEqual([NEWEST - 3, NEWEST - 2, NEWEST - 1]);
  });

  it("counts what the ledger took and not what it could have taken", async () => {
    await save(...prices(...Array.from({ length: 8 }, () => ({ most: MOST, charged: 10n * XLM }))));
    const report = await run();
    // After five of them 50 are spent, and a sixth can still be paid.
    expect(report.posted.map(({ cost }) => cost)).toEqual(Array.from({ length: 6 }, () => 100_000_000n));
    expect(report.problem).toBe("this run reached its limit of 100.00 XLM");
  });

  it("counts the most an hour could cost when the answer got lost", async () => {
    await save(...prices(...Array.from({ length: 4 }, () => ({ most: MOST, charged: 10n * XLM }))));
    contract.deliver = async (post) => {
      post();
      throw new Error("socket hang up");
    };
    const report = await run();
    expect(report.posted.map(({ cost }) => cost)).toEqual([500_000_000n, 500_000_000n]);
    expect(report.problem).toBe("this run reached its limit of 100.00 XLM");
  });

  it("starts counting again in the next run", async () => {
    await save(...prices({ most: MOST }, { most: MOST }, { most: MOST }, { most: MOST }));
    expect(hoursIn(await run())).toEqual([NEWEST - 3, NEWEST - 2]);
    expect(hoursIn(await run())).toEqual([NEWEST - 1, NEWEST]);
  });

  it("stops where the cost jumps, keeps what was posted, and goes on once it is normal again", async () => {
    await save(...prices({ most: XLM }, { most: XLM }, { most: 80n * XLM }, { most: XLM }));
    const report = await run();
    expect(hoursIn(report)).toEqual([NEWEST - 3, NEWEST - 2]);
    expect(report.problem).toBe(`hour ${NEWEST - 1} could cost up to 80.00 XLM, and the limit is 50.00`);
    expect(report.behind).toBe(2);
    expect(contract.sent).toEqual([NEWEST - 3, NEWEST - 2]);

    contract.price = () => ({ most: XLM, charged: XLM });
    expect(hoursIn(await run())).toEqual([NEWEST - 1, NEWEST]);
  });
});

describe("a contract that cannot be read", () => {
  it.each([
    [new Error("fetch failed"), "fetch failed"],
    [{ code: -32000, message: "the server is starting" }, "the server is starting"],
    ["just a text", "just a text"],
  ])("at the start: asks nothing more and sends nothing (%o)", async (error, text) => {
    await save(NEWEST);
    vi.spyOn(contract, "postedHours").mockRejectedValueOnce(error);
    expect(await run()).toEqual({ ...NOTHING, problem: `the contract could not be read: ${text}` });
    expect(contract.tried).toEqual([]);
  });

  it.each([
    ["wasOverturned", [NEWEST - 2]],
    ["prepare", [NEWEST - 2]],
    ["landed", [NEWEST - 2, NEWEST - 1]],
  ] as const)("halfway, in %s: stops, and counts what it did", async (name, sent) => {
    await save(...range(NEWEST - 2, NEWEST));
    const original = contract[name].bind(contract) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(contract, name) as unknown as { mockImplementation(f: (...args: unknown[]) => Promise<unknown>): void };
    let broken = true;
    spy.mockImplementation((...args) => (broken && args[0] === NEWEST - 1 ? Promise.reject({ message: "no answer" }) : original(...args)));

    const report = await run();
    expect(hoursIn(report)).toEqual([NEWEST - 2]);
    expect(report).toMatchObject({ behind: 2, problem: `hour ${NEWEST - 1}: no answer`, needsPerson: [] });
    expect(contract.sent).toEqual(sent);

    broken = false;
    expect((await run()).behind).toBe(0);
    // Whatever was sent before is not sent again.
    expect(contract.sent).toEqual(range(NEWEST - 2, NEWEST));
  });
});

describe("how far behind", () => {
  it("is not known while the contract holds nothing", async () => {
    await save(NEWEST);
    contract.deliver = () => Promise.reject(new Error("no"));
    expect((await run()).behind).toBeNull();
  });

  it("counts from the newest posted hour, also when nothing is due", async () => {
    await alreadyPosted(NEWEST - 7, NEWEST - 60);
    expect((await run()).behind).toBe(7);
  });

  it("is not known either while the contract holds only hours from before the first one", async () => {
    // As it is with the sample numbers that were posted before the keeper existed.
    await alreadyPosted(NEWEST - 7);
    const from = (firstHour: number) => run({ token: { ...TOKEN, firstHour } });
    expect((await from(NEWEST - 6)).behind).toBeNull();
    expect((await from(NEWEST - 7)).behind).toBe(7);
  });

  it("uses the time at the end of the run", async () => {
    await save(NEWEST);
    contract.now = (NEWEST + 2) * 3600 + 119;
    contract.deliver = async (post) => {
      const cost = post();
      contract.now += 1;
      return cost;
    };
    // While this hour was posted, the next one became readable.
    expect((await run()).behind).toBe(1);
  });
});

describe("a trial", () => {
  const trial = () => run({ trial: true });

  it("asks about the newest due hour only, and changes nothing", async () => {
    await save(...range(NEWEST - 30, NEWEST));
    await alreadyPosted(NEWEST - 10);
    const before = holdings();
    expect(await trial()).toEqual({ ...NOTHING, posting: false, trial: { hour: NEWEST, maxFee: 3_000_000n }, behind: 10 });
    expect(contract.tried).toEqual([NEWEST]);
    expect(contract.sent).toEqual([]);
    expect(contract.paid).toBe(0n);
    expect(holdings()).toEqual(before);
  });

  it("works with a folder that holds only the hours somebody just read", async () => {
    // The first command under "Try it" in the README gives the newest 12, and the contract shows ten days.
    await alreadyPosted(...range(NEWEST - 30, NEWEST - 1));
    await rm(join(dir, TOKEN.folder), { recursive: true });
    await save(...range(NEWEST - 11, NEWEST));
    expect(await trial()).toMatchObject({ trial: { hour: NEWEST }, behind: 1, problem: null, needsPerson: [] });
    // With the same files, posting for real would stop.
    expect((await run()).needsPerson).toEqual([expect.stringContaining(`holds numbers for 19 hours, up to hour ${NEWEST - 12} that are not in our files`)]);
  });

  it("has nothing to ask when nothing is due", async () => {
    await save(NEWEST);
    await alreadyPosted(NEWEST);
    expect(await trial()).toEqual({ ...NOTHING, posting: false, behind: 0 });
    expect(contract.tried).toEqual([]);
  });

  it.each<[string, () => unknown, Partial<PostReport>]>([
    ["a cost far over the limit", () => (contract.price = () => ({ most: 900n * XLM, charged: 1n })), { trial: { hour: NEWEST, maxFee: 9_000_000_000n } }],
    ["a refusal", () => (contract.keeperIsActive = false), { needsPerson: [`Hour ${NEWEST} was refused: the contract does not accept hours from this account.`] }],
    ["an hour nobody needs any more", () => contract.refusedAnyway.set(NEWEST, 102), {}],
    [
      "an overturned hour",
      async () => {
        await alreadyPosted(NEWEST);
        contract.overturn(NEWEST);
      },
      { needsPerson: [`Hour ${NEWEST} was posted before and lost a dispute, so its numbers have to be looked at first.`] },
    ],
    ["a contract that cannot be read", () => vi.spyOn(contract, "postedHours").mockRejectedValue(new Error("down")), { problem: "the contract could not be read: down" }],
    ["a trial run that fails", () => vi.spyOn(contract, "prepare").mockRejectedValue(new Error("down")), { problem: `hour ${NEWEST}: down` }],
  ])("sends nothing with %s", async (_, arrange, expected) => {
    await save(NEWEST - 1, NEWEST);
    await arrange();
    expect(await trial()).toEqual({ ...NOTHING, posting: false, ...expected });
    expect(contract.sent).toEqual([]);
    expect(contract.held.size).toBe(0);
  });

  it("sends nothing with an hour that has no numbers", async () => {
    await saveText(NEWEST, hourText(NEWEST, { prices: 0 }));
    expect(await trial()).toEqual({
      ...NOTHING,
      posting: false,
      withoutNumbers: [{ hour: NEWEST, why: "only 0 of 12 price readings are good, and 9 are needed" }],
    });
    expect(contract.tried).toEqual([]);
  });
});

describe("stopping halfway and running again", () => {
  const hours = range(NEWEST - 4, NEWEST);
  /** Each one spoils the first try for one hour only. */
  const troubles: Record<string, (hour: number) => void> = {
    "the answer is lost after the hour was posted": (hour) => onceFor(hour, (post) => (post(), Promise.reject(new Error("lost")))),
    "the answer is lost before the hour was posted": (hour) => onceFor(hour, () => Promise.reject(new Error("lost"))),
    "the cost jumps": (hour) => {
      let first = true;
      contract.price = (asked) => {
        if (asked !== hour || !first) return { most: XLM, charged: XLM };
        first = false;
        return { most: 51n * XLM, charged: XLM };
      };
    },
    "the contract cannot be read": (hour) => {
      const original = contract.landed.bind(contract);
      let first = true;
      vi.spyOn(contract, "landed").mockImplementation((asked) => {
        if (asked !== hour || !first) return original(asked);
        first = false;
        return Promise.reject(new Error("no answer"));
      });
    },
  };

  function onceFor(hour: number, broken: ContractModel["deliver"]): void {
    let first = true;
    contract.deliver = async (post, sent) => {
      if (sent !== hour || !first) return post();
      first = false;
      return broken(post, sent);
    };
  }

  it.each(Object.keys(troubles).flatMap((name) => hours.map((hour) => [name, hour] as const)))(
    "gives the same hours as one go: %s, at hour %i",
    async (name, hour) => {
      // Part of every hour's supply has nothing to explain it, so that it matters which hour it is measured against.
      for (const [i, saved] of hours.entries()) {
        await saveText(saved, hourText(saved, { supply: supplyAfter(saved) + BigInt(i) * 2_000_000_000_000n }));
      }
      await run();
      const oneGo = holdings();
      expect(oneGo.map((held) => held.hour)).toEqual(hours);

      contract = new ContractModel(NOW);
      troubles[name]!(hour);
      await run();
      contract.now += HALF_HOUR;
      await run();
      expect(holdings()).toEqual(oneGo);
    },
  );
});

describe("whatever happens", () => {
  /** A small source of random numbers from 0 to 1 that gives the same ones on every machine. */
  function randomFrom(seed: number): () => number {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
  }

  /** Two hours of runs over a random mix of good, broken and refused hours, with answers that get lost. Gives how many hours were sent. */
  async function history(seed: number): Promise<number> {
    const random = randomFrom(seed);
    const chance = (share: number) => random() < share;
    contract = new ContractModel(NOW);
    /** The hours that may be sent, with the text of their files. */
    const good = new Map<number, string>();

    for (const hour of range(NEWEST - 14, NEWEST)) {
      let text = hourText(hour, { supply: supplyAfter(hour) + BigInt(Math.floor(random() * 3e12)) });
      const kind = random();
      if (kind < 0.08) text = hourText(hour, { prices: Math.floor(random() * 9) });
      else if (kind < 0.16) text = text.replace("\n", "\n\n");
      else if (kind < 0.22) alreadyPostedFrom(text, hour);
      else if (kind < 0.28) {
        alreadyPostedFrom(text, hour);
        contract.overturn(hour);
      } else if (kind < 0.33) contract.inPieces.add(hour);
      else if (kind < 0.38) contract.refusedAnyway.set(hour, [4, 100, 101, 102, 103, 104, 115, 7][Math.floor(random() * 8)]!);
      else good.set(hour, text);
      await saveText(hour, text);
    }
    contract.price = () => {
      const most = BigInt(Math.floor(random() * 6e8));
      return { most, charged: most / 2n };
    };

    // An error thrown in here would only look like a lost answer, so what is wrong is written down and checked at the end.
    const wrong: string[] = [];
    const expected = new Map<number, object>();
    const prepare = contract.prepare.bind(contract);
    vi.spyOn(contract, "prepare").mockImplementation(async (hour, signals, hash) => {
      if (chance(0.05)) throw { message: "no answer" };
      const prepared = await prepare(hour, signals, hash);
      const send = () => {
        if (prepared.maxFee > 500_000_000n) wrong.push(`hour ${hour} was sent for up to ${prepared.maxFee}`);
        return prepared.send();
      };
      return { ...prepared, send };
    });
    contract.deliver = async (post, hour) => {
      if (contract.held.has(hour)) wrong.push(`hour ${hour} was sent again`);
      if (chance(0.05)) throw new Error("lost on the way there");
      const text = good.get(hour);
      if (text && chance(0.05)) {
        // Another run of ours was faster.
        alreadyPostedFrom(text, hour);
        return post();
      }
      if (text) expected.set(hour, { ...numbersOf(text, contract.held.get(hour - 1)?.supply ?? null), inputs_hash: sha256(text) });
      const cost = post();
      if (chance(0.1)) throw new Error("lost on the way back");
      return cost;
    };

    for (let i = 0; i < 8; i++) {
      const [paid, sent, trial] = [contract.paid, contract.sent.length, chance(0.2)];
      const report = await run({ trial });
      const now = contract.sent.slice(sent);
      if (trial) expect(now, `trial in history ${seed}`).toEqual([]);
      expect(contract.paid - paid, `spent in history ${seed}`).toBeLessThanOrEqual(1_000_000_000n);
      expect(now, `oldest first in history ${seed}`).toEqual([...now].sort((a, b) => a - b));
      for (const { hour, signals } of report.posted) expect(contract.held.get(hour), `history ${seed}`).toMatchObject(signals);
      contract.now += 900;
    }

    expect(wrong, `history ${seed}`).toEqual([]);
    for (const [hour, numbers] of expected) expect(contract.held.get(hour), `history ${seed}`).toMatchObject(numbers);
    expect(contract.sent.filter((hour) => !good.has(hour)), `history ${seed}`).toEqual([]);
    return contract.sent.length;
  }

  it("sends only good hours, never one the contract has, and never for more than the limits", async () => {
    const root = dir;
    let sent = 0;
    for (const seed of range(1, 40)) {
      dir = join(root, String(seed));
      sent += await history(seed);
    }
    dir = root;
    // Shows that these histories do send hours, so that the checks above had something to check.
    expect(sent).toBeGreaterThan(200);
  });
});

describe("messageOf", () => {
  it.each([
    [new Error("plain"), "plain"],
    [{ code: -32603, message: "from a server" }, "from a server"],
    [new Error("Account not found: GABC"), "the keeper's account could not be read"],
    [{ message: 7 }, "7"],
    ["a text", "a text"],
    [42, "42"],
    [null, "null"],
    [undefined, "undefined"],
  ])("%o", (error, text) => {
    expect(messageOf(error)).toBe(text);
  });
});

describe("xlm", () => {
  it.each([
    [0n, "0.00"],
    [1_200_000n, "0.12"],
    [10_000_000n, "1.00"],
    [500_000_000n, "50.00"],
    [12_345_678_901n, "1234.5678901"],
    [1n, "0.0000001"],
    [4_999_999_999n, "499.9999999"],
    [500_000_001n, "50.0000001"],
    [1_230_000n, "0.123"],
  ])("%s is %s", (amount, text) => {
    expect(xlm(amount)).toBe(text);
  });
});
