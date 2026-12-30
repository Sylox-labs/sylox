import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Networks as Passphrases } from "@stellar/stellar-sdk";
import { Networks } from "@sylox/sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type KeeperConfig, type Server, type TokenSource } from "./config.js";
import type { MeasureReport } from "./measure.js";
import * as net from "./net.js";
import * as oracle from "./oracle.js";
import { writeHourText } from "./store.js";
import { ContractModel, TOKEN, hourText, numbersOf } from "./testing/contract-model.js";

const KEY = Keypair.random();
const OTHER_KEY = Keypair.random();
const DAY = Date.parse("2027-01-03T00:00:00Z") / 1000;
const USDC = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

let home: string;
let data: string;
let config: KeeperConfig;
let token: TokenSource;
let contract: ContractModel;
let http: { rpc: ReturnType<typeof vi.fn<net.Http["rpc"]>>; get: ReturnType<typeof vi.fn<net.Http["get"]>> };
let measureToken: ((...args: unknown[]) => Promise<MeasureReport>) | null;
const riskOracle = vi.fn<typeof oracle.riskOracle>();

const deployment = (changes: object = {}) =>
  JSON.stringify({
    passphrase: Passphrases.TESTNET,
    rpc_url: "https://deployment.test",
    contracts: { risk_oracle: { id: Networks.Testnet.contracts.riskOracle }, event_registry: { id: Networks.Testnet.contracts.eventRegistry } },
    tracked_asset: { contract_id: TOKEN.contract, classic_asset: USDC },
    identities: { keeper: KEY.publicKey() },
    ...changes,
  });

const account = (balance: string): net.Answer => ({ found: true, body: { balances: [{ asset_type: "credit_alphanum4", balance: "1.0000000" }, { asset_type: "native", balance }] }, latestLedger: 1 });
/** What a server says that is up. The made-up hours have a ledger every five seconds since 1970. */
const healthy = () => ({ status: "healthy", latestLedger: Math.floor(contract.now / 5) });
const down = (server: Server) => Promise.reject(new net.ServerProblem(server, "could not be reached"));

/** Sets the time of day, for the program and for the ledger. */
function setClock(time: string): void {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  const now = DAY + hours * 3600 + minutes * 60;
  vi.setSystemTime(now * 1000);
  contract.now = now;
}
/** The newest hour that can be read at this time of day. */
const newestAt = (time: string) => DAY / 3600 + Number(time.split(":")[0]) - 1;
const save = (hour: number) => writeHourText(data, token.folder, hour, hourText(hour, { token }));

/** Makes the contract hold the numbers of this hour's file. */
const nowPosted = (hour: number) => contract.put(hour, numbersOf(hourText(hour, { token }), null), new Uint8Array(32));
/** An hour that the keeper saved and posted before a test starts. */
async function alreadyPosted(hour: number): Promise<void> {
  await save(hour);
  nowPosted(hour);
}

const readOrNothing = (name: string) => readFile(join(home, name), "utf8").catch(() => "");

/** Runs `main.ts` from the top, as the command line does. */
async function keeper(...args: string[]): Promise<{ code: unknown; text: string; everything: string }> {
  vi.resetModules();
  vi.doMock("./net.js", () => ({ ...net, publicHttp: () => http }));
  vi.doMock("./oracle.js", () => ({ ...oracle, riskOracle }));
  if (measureToken) vi.doMock("./measure.js", () => ({ measureToken }));
  else vi.doUnmock("./measure.js");

  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  // The program may end by itself or with process.exit. Only the code counts here.
  const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
    process.exitCode = code;
    return undefined as never;
  });
  const others = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info"), vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")];
  const [argv, exitCode] = [process.argv, process.exitCode];
  process.argv = ["node", "keeper", ...args];
  try {
    await import("./main.js");
    const text = print.mock.calls.flat().join("\n");
    const rest = others.flatMap((spy) => spy.mock.calls.flat().map(String));
    return { code: process.exitCode, text, everything: [text, ...rest, await readOrNothing("summary"), await readOrNothing("output")].join("\n") };
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    for (const spy of [print, exit, ...others]) spy.mockRestore();
  }
}
const post = (...options: string[]) => keeper("post", "--data", data, ...options);

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "keeper-main-"));
  data = join(home, "data");
  await writeFile(join(home, "deployment.json"), deployment());
  vi.stubEnv("KEEPER_DEPLOYMENT", join(home, "deployment.json"));
  vi.stubEnv("SYLOX_KEEPER_SECRET", KEY.secret());
  // On GitHub these two are set for the test run itself, which must not get our texts.
  vi.stubEnv("GITHUB_STEP_SUMMARY", join(home, "summary"));
  vi.stubEnv("GITHUB_OUTPUT", join(home, "output"));

  config = await loadConfig(process.env);
  token = config.tokens[0]!;
  contract = new ContractModel(0);
  riskOracle.mockReset().mockImplementation(() => contract);
  http = { rpc: vi.fn(async () => healthy()), get: vi.fn(async () => account("9000.0000000")) };
  measureToken = null;
  vi.useFakeTimers({ toFake: ["Date"] });
  setClock("11:05");
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

describe("post", () => {
  it("posts what is due and tells the whole story, on the screen and in GitHub's summary", async () => {
    const hour = newestAt("11:05");
    await save(hour);
    const { code, text } = await post();
    expect(code).toBe(0);
    expect(contract.sent).toEqual([hour]);
    expect(text).toBe(
      [
        "## Posting USDC",
        "",
        "The newest closed hour is posted.",
        "",
        "| Hour from | Price in USD | Sellable USDC | Net redeemed USDC | Supply of USDC |",
        "| --- | --- | --- | --- | --- |",
        "| 2027-01-03 10:00 UTC | 1.007141 | 50,769 | -300,000 | 101,500,000 |",
        "",
        "This cost 0.12 XLM.",
        "",
        "The keeper's account holds 9000.00 XLM.",
        "",
      ].join("\n"),
    );
    expect(await readOrNothing("summary")).toBe(`${text}\n`);
    // Only reading tells the workflow how many files there are to save.
    expect(await readOrNothing("output")).toBe("");
  });

  it("adds to the summary and leaves what is there", async () => {
    await writeFile(join(home, "summary"), "from the step before\n");
    const { text } = await post();
    expect(await readOrNothing("summary")).toBe(`from the step before\n${text}\n`);
  });

  it("works outside GitHub, where there is no summary", async () => {
    vi.stubEnv("GITHUB_STEP_SUMMARY", undefined);
    expect((await post()).code).toBe(0);
    expect(await readOrNothing("summary")).toBe("");
  });

  it("talks to the deployment's contract about the token, signed by the keeper", async () => {
    await post();
    expect(riskOracle).toHaveBeenCalledTimes(1);
    const [network, contractId, keeperId, signer] = riskOracle.mock.calls[0]!;
    expect(network).toEqual({ ...config.network, rpcUrl: config.eventServers[0]!.url });
    expect(network.networkPassphrase).toBe("Test SDF Network ; September 2015");
    expect(contractId).toBe(TOKEN.contract);
    expect(keeperId).toBe(KEY.publicKey());
    expect(signer?.publicKey).toBe(KEY.publicKey());
  });

  it.each([
    ["11:05", "all are up", [], [0]],
    ["11:05", "the first is down", [0], [0, 1]],
    ["11:05", "only the third is up", [0, 1], [0, 1, 2]],
    // The second run of an hour starts with the second server.
    ["11:35", "all are up", [], [1]],
    ["11:35", "the second is down", [1], [1, 2]],
    ["11:35", "only the first is up", [1, 2], [1, 2, 0]],
  ])("at %s, uses the first server that is up when %s", async (time, _, broken, asked) => {
    setClock(time);
    http.rpc.mockImplementation(async (server) => (broken.includes(config.eventServers.findIndex(({ url }) => url === server.url)) ? down(server) : healthy()));
    await post();
    expect(riskOracle.mock.calls[0]![0].rpcUrl).toBe(config.eventServers[asked.at(-1)!]!.url);
    expect(http.rpc.mock.calls.map(([server, method]) => [server.url, method])).toEqual(asked.map((i) => [config.eventServers[i]!.url, "getHealth"]));
  });

  it.each([
    { status: "unhealthy", latestLedger: 400_000_000 },
    { latestLedger: 400_000_000 },
    { status: "healthy" },
    { status: "healthy", latestLedger: "400000000" },
    {},
    "healthy",
  ])("does not use a server that says %o", async (answer) => {
    http.rpc.mockResolvedValueOnce(answer);
    await post();
    expect(riskOracle.mock.calls[0]![0].rpcUrl).toBe(config.eventServers[1]!.url);
  });
});

describe("the key", () => {
  it.each([["11:05"], ["11:35"]])("must be there to post (%s)", async (time) => {
    setClock(time);
    await save(newestAt(time));
    vi.stubEnv("SYLOX_KEEPER_SECRET", undefined);
    const { code, text } = await post();
    expect(code).toBe(1);
    expect(text).toBe("## The keeper could not run\n\nSYLOX_KEEPER_SECRET is not set, so nothing can be posted.\n");
    expect(contract.tried).toEqual([]);
    expect(http.rpc).not.toHaveBeenCalled();
  });

  it("must not be empty", async () => {
    vi.stubEnv("SYLOX_KEEPER_SECRET", "");
    expect((await post()).text).toContain("SYLOX_KEEPER_SECRET is not set");
  });

  it("must be the keeper's, and is never shown", async () => {
    await save(newestAt("11:05"));
    vi.stubEnv("SYLOX_KEEPER_SECRET", OTHER_KEY.secret());
    const { code, text, everything } = await post();
    expect(code).toBe(1);
    expect(text).toBe("## The keeper could not run\n\nThe key in SYLOX_KEEPER_SECRET is for another account than the one the contract accepts hours from.\n");
    expect(everything).not.toContain(OTHER_KEY.secret());
    expect(riskOracle).not.toHaveBeenCalled();
  });

  it("is never shown in a run that posts, or in one that fails", async () => {
    await save(newestAt("11:05"));
    expect((await post()).everything).not.toContain(KEY.secret());
    vi.spyOn(contract, "postedHours").mockRejectedValue(new Error("no answer"));
    const failed = await post();
    expect(failed.text).toContain("no answer");
    expect(failed.everything).not.toContain(KEY.secret());
  });
});

describe("a trial", () => {
  const trial = () => post("--trial");

  beforeEach(() => vi.stubEnv("SYLOX_KEEPER_SECRET", undefined));

  it("needs no key, sends nothing, and says what the contract would do", async () => {
    await save(newestAt("11:05"));
    const { code, text } = await trial();
    expect(code).toBe(0);
    expect(text).toContain("This was a trial, so nothing was sent. The contract would take the hour of 2027-01-03 10:00 UTC, for at most 0.30 XLM.");
    expect(contract.tried).toHaveLength(1);
    expect(contract.sent).toEqual([]);
    expect(riskOracle.mock.calls[0]![3]).toBeUndefined();
  });

  it("does not even look at a key that is there", async () => {
    vi.stubEnv("SYLOX_KEEPER_SECRET", OTHER_KEY.secret());
    expect((await trial()).code).toBe(0);
    expect(riskOracle.mock.calls[0]![3]).toBeUndefined();
  });

  it.each<[string, () => unknown]>([
    ["the newest posted hour is far behind", () => alreadyPosted(newestAt("08:05") - 4)],
    ["the contract refuses", () => save(newestAt("08:05")).then(() => (contract.keeperIsActive = false))],
    ["the contract cannot be read", () => vi.spyOn(contract, "postedHours").mockRejectedValue(new Error("no answer"))],
    ["every server is down", () => http.rpc.mockImplementation(down)],
    ["the balance is low", () => http.get.mockResolvedValue(account("1.0000000"))],
  ])("never sends an email: %s", async (_, arrange) => {
    // The one run of the day that may send one for any of these.
    setClock("08:05");
    await arrange();
    expect((await trial()).code).toBe(0);
    expect(contract.sent).toEqual([]);
  });
});

describe("when a run fails, so that GitHub sends an email", () => {
  /** The exit code of a run that finds the contract this many hours behind. */
  async function codeAt(time: string, behind: number): Promise<unknown> {
    setClock(time);
    await alreadyPosted(newestAt(time) - behind);
    return (await post()).code;
  }

  it.each([
    ["11:05", 0, 0],
    ["11:05", 3, 0],
    ["11:05", 4, 1],
    ["11:35", 4, 0],
    ["11:05", 5, 0],
    ["11:05", 12, 1],
    ["11:35", 12, 0],
    ["11:05", 24, 1],
    ["11:05", 48, 1],
    ["11:05", 49, 0],
    ["08:05", 49, 1],
    ["08:35", 49, 0],
  ])("at %s, %i hours behind: %i", async (time, behind, code) => {
    expect(await codeAt(time, behind)).toBe(code);
  });

  it.each([
    ["11:05", 1, 0],
    ["11:05", 2, 1],
    ["11:35", 2, 0],
    ["08:05", 1, 1],
  ])("at %s, when a person is needed and it is %i hours behind: %i", async (time, behind, code) => {
    setClock(time);
    await alreadyPosted(newestAt(time) - behind);
    contract.keeperIsActive = false;
    await save(newestAt(time));
    const run = await post();
    expect(run.text).toContain("**Someone has to look at this:**");
    expect(run.code).toBe(code);
  });

  it("sends one for the hour that needs a person, also when something else will pass by itself", async () => {
    const newest = newestAt("11:05");
    await alreadyPosted(newest - 2);
    await writeHourText(data, token.folder, newest - 3, "{}");
    await save(newest);
    contract.deliver = () => Promise.reject(new Error("no answer"));
    const run = await post();
    expect(run.text).toContain("Stopped early:");
    expect(run.text).toContain("**Someone has to look at this:**");
    expect(run.code).toBe(1);
  });

  it("sends none while it catches up and nothing is wrong", async () => {
    const newest = newestAt("11:05");
    for (let hour = newest - 59; hour <= newest; hour++) await save(hour);
    const run = await post();
    expect(run.text).toContain("The newest posted hour is 48 hours behind.");
    expect(run.text).toContain("48 newer hours are left for the next runs.");
    expect(run.code).toBe(0);
    // The same number of hours behind, with nothing left that could be posted.
    contract.held.clear();
    contract.sent.length = 0;
    await rm(data, { recursive: true });
    await alreadyPosted(newest - 48);
    expect((await post()).code).toBe(1);
  });

  it("sends one when the contract holds an hour that is not ours", async () => {
    const newest = newestAt("11:05");
    contract.put(newest, numbersOf(hourText(newest - 24, { token }), null), new Uint8Array(32));
    await save(newest);
    await alreadyPosted(newest - 2);
    const run = await post();
    expect(run.text).toContain(`- The contract holds numbers for hour ${newest} (2027-01-03 10:00 UTC) that are not in our files. Somebody else may be posting with the keeper's key, so nothing was posted.`);
    expect(run.text).toContain("The newest posted hour is 2 hours behind.");
    expect(run.code).toBe(1);
    expect(contract.sent).toEqual([]);
  });

  it("posts nothing from before a wipe to the contracts that were deployed since, and sends one twice a day", async () => {
    setClock("20:05");
    await save(newestAt("20:05"));
    http.rpc.mockResolvedValue({ status: "healthy", latestLedger: 5_000 });
    const run = await post();
    expect(run.text).toContain("- Testnet was wiped and started again. What to do now is in services/keeper/README.md.");
    expect(run.code).toBe(1);
    expect(contract.tried).toEqual([]);
  });

  // As after a wipe, when saving never worked since, or when the feed is no longer where the settings say.
  it.each([
    ["08:05", 1],
    ["08:35", 0],
    ["11:05", 0],
    ["20:05", 1],
    ["20:35", 0],
  ])("sends one twice a day while nothing was ever posted, although no step of the run says that something is wrong (%s: %i)", async (time, code) => {
    setClock(time);
    const nothingSaved = await post();
    await writeHourText(data, token.folder, newestAt(time), hourText(newestAt(time), { token, prices: 0 }));
    const noPrices = await post();
    expect(noPrices.text).toContain("only 0 of 12 price readings are good, and 9 are needed");
    for (const run of [nothingSaved, noPrices]) {
      expect(run.text).toContain("No hour has been posted yet.");
      expect(run.code).toBe(code);
    }
  });

  it.each([
    ["11:05", 0],
    ["11:35", 0],
    ["08:05", 1],
    ["08:35", 0],
    ["20:05", 1],
  ])("at %s, with every server down: %i", async (time, code) => {
    setClock(time);
    await save(newestAt(time));
    http.rpc.mockImplementation(down);
    const run = await post();
    const [first, second, third] = config.eventServers.map(({ name }) => `${name} could not be reached`);
    const problems = time.endsWith(":35") ? [second, third, first] : [first, second, third];
    expect(run.text).toBe(`## Posting\n\nNothing was posted, because no server could be asked: ${problems.join("; ")}. The next run tries again.\n`);
    expect(run.code).toBe(code);
    expect(contract.sent).toEqual([]);
    expect(await readOrNothing("summary")).toBe(`${run.text}\n`);
  });

  it.each([
    ["11:05", 0],
    ["08:05", 1],
    ["08:35", 0],
  ])("at %s, with a contract that cannot be read: %i", async (time, code) => {
    setClock(time);
    vi.spyOn(contract, "postedHours").mockRejectedValue(new Error("no answer"));
    const run = await post();
    expect(run.text).toContain("Stopped early: the contract could not be read: no answer. The next run tries again.");
    expect(run.code).toBe(code);
  });

  it.each([
    ["08:05", "499.9999999", 1],
    ["08:35", "499.9999999", 0],
    ["11:05", "499.9999999", 0],
    ["08:05", "500.0000000", 0],
    ["08:05", "0.0000000", 1],
  ])("at %s, with %s XLM left: %i", async (time, balance, code) => {
    setClock(time);
    await alreadyPosted(newestAt(time));
    http.get.mockResolvedValue(account(balance));
    const run = await post();
    expect(run.code).toBe(code);
    expect(run.text.includes("which is under 500.00. It has to be filled up.")).toBe(balance !== "500.0000000");
  });

  it.each(["rpc", "get"] as const)("does not take a mistake in the program for a server that is down (%s)", async (name) => {
    http[name].mockRejectedValue(new TypeError("x is not a function"));
    const run = await post();
    expect(run.text).toBe("## The keeper could not run\n\nx is not a function\n");
    expect(run.code).toBe(1);
  });

  it("sends one for a run that could not even start, at any time", async () => {
    setClock("11:35");
    vi.stubEnv("KEEPER_DEPLOYMENT", join(home, "nowhere.json"));
    const run = await post();
    expect(run.code).toBe(1);
    expect(run.text).toMatch(/^## The keeper could not run\n\nENOENT/);
  });
});

describe("the balance", () => {
  it("is asked from the second server when the first one is down or makes no sense", async () => {
    for (const first of [down, async (): Promise<net.Answer> => ({ found: true, body: { balances: [] }, latestLedger: 1 }), async (): Promise<net.Answer> => ({ found: false, body: {}, latestLedger: 1 })]) {
      http.get.mockReset().mockImplementationOnce(first).mockResolvedValue(account("777.0000000"));
      expect((await post()).text).toContain("The keeper's account holds 777.00 XLM.");
      expect(http.get.mock.calls).toEqual(config.historyServers.map((server) => [server, `/accounts/${KEY.publicKey()}`]));
    }
  });

  it("sends no email when no server knows it, also on the run that would warn about it", async () => {
    setClock("08:05");
    await alreadyPosted(newestAt("08:05"));
    http.get.mockImplementation(down);
    const { code, text } = await post();
    expect(code).toBe(0);
    expect(text).toContain("The balance of the keeper's account could not be read this time.");
    expect(text).not.toContain("account holds");
  });
});

describe("measure", () => {
  const out = () => join(home, "out");
  const measure = () => keeper("measure", "--data", data, "--out", out());
  const report = (changes: Partial<MeasureReport> = {}): MeasureReport => ({ saved: [], missing: [], noted: 0, left: 0, behind: 0, needsPerson: [], ...changes });

  it("tells the workflow how many files there are to save, hours and notes together", async () => {
    await writeFile(join(home, "output"), "from=before\n");
    const { parseHour } = await import("@sylox/recompute");
    const saved = [499_702, 499_701, 499_700].map((hour) => parseHour(hourText(hour)));
    const asked = vi.fn(async () => report({ saved, noted: 2 }));
    measureToken = asked;
    const { code, text } = await measure();
    expect(code).toBe(0);
    expect(text).toContain("## Reading USDC");
    expect(await readOrNothing("output")).toBe("from=before\nfiles=5\n");
    expect(await readOrNothing("summary")).toBe(`${text}\n`);
    expect(asked.mock.calls).toEqual([[http, config, token, { data, out: out() }, contract.now]]);
  });

  it("works outside GitHub, where nobody asks for the number", async () => {
    vi.stubEnv("GITHUB_OUTPUT", undefined);
    measureToken = async () => report();
    expect((await measure()).code).toBe(0);
    expect(await readOrNothing("output")).toBe("");
  });

  it("needs no key", async () => {
    vi.stubEnv("SYLOX_KEEPER_SECRET", undefined);
    measureToken = async () => report();
    expect((await measure()).code).toBe(0);
  });

  it.each([
    ["11:05", report({ behind: 4 }), 1],
    ["11:35", report({ behind: 4 }), 0],
    ["11:05", report({ behind: 1, needsPerson: ["a wipe"] }), 0],
    ["11:05", report({ behind: 2, needsPerson: ["a wipe"] }), 1],
    ["11:35", report({ behind: 2, needsPerson: ["a wipe"] }), 0],
    ["11:05", report({ behind: 1, missing: [{ hour: 499_700, why: "down" }] }), 0],
    ["08:05", report({ behind: null, missing: [{ hour: 499_700, why: "down" }] }), 1],
    ["11:05", report({ behind: null, missing: [{ hour: 499_700, why: "down" }] }), 0],
    ["08:05", report({ behind: null }), 1],
    ["11:05", report({ behind: null }), 0],
    ["08:05", report({ behind: null, left: 60 }), 0],
  ])("at %s, with %o: %i", async (time, found, code) => {
    setClock(time);
    measureToken = async () => found;
    expect((await measure()).code).toBe(code);
  });

  it.each([
    ["11:05", 0],
    ["08:05", 1],
    ["08:35", 0],
  ])("does not fail every run when every server is down (%s: %i)", async (time, code) => {
    setClock(time);
    http = { rpc: vi.fn(down), get: vi.fn(down) };
    const run = await measure();
    expect(run.text).toContain("Not read this time. The next run tries again:");
    expect(run.code).toBe(code);
    expect(await readOrNothing("output")).toBe("files=0\n");
    expect(await readdir(out()).catch(() => "nothing was written")).toBe("nothing was written");
  });
});

describe("the command line", () => {
  it.each([
    ["nothing", []],
    ["an unknown command", ["build", "--data", "d", "--out", "o"]],
    ["measure without --data", ["measure", "--out", "o"]],
    ["measure without --out", ["measure", "--data", "d"]],
    ["measure with something left over", ["measure", "--data", "d", "--out", "o", "more"]],
    ["post without --data", ["post"]],
    ["post with an empty --data", ["post", "--data", ""]],
    ["post with something left over", ["post", "--data", "d", "more"]],
  ])("explains itself after %s", async (_, args) => {
    measureToken = vi.fn();
    const { code, text } = await keeper(...args);
    expect(code).toBe(1);
    expect(text).toContain("## The keeper could not run\n\nUsage:\n  keeper measure --data");
    expect(measureToken).not.toHaveBeenCalled();
    expect(http.rpc).not.toHaveBeenCalled();
    expect(await readOrNothing("output")).toBe("");
  });

  it.each([
    [["post", "--data", "d", "--dry"], "Unknown option '--dry'"],
    [["post", "--data"], "--data"],
  ])("refuses an option it does not know: %j", async (args, message) => {
    const { code, text } = await keeper(...args);
    expect(code).toBe(1);
    expect(text).toContain(message);
    expect(http.rpc).not.toHaveBeenCalled();
  });

  it.each(["measure", "post"])("runs %s on testnet only", async (command) => {
    await writeFile(join(home, "deployment.json"), deployment({ passphrase: Passphrases.PUBLIC }));
    const { code, text } = await keeper(command, "--data", data, "--out", join(home, "out"));
    expect(code).toBe(1);
    expect(text).toBe("## The keeper could not run\n\nThe keeper runs on testnet only, and this deployment file is for another network.\n");
    expect(http.rpc).not.toHaveBeenCalled();
    expect(http.get).not.toHaveBeenCalled();
  });
});

describe("as a program of its own", () => {
  let program: string;

  beforeAll(async () => {
    program = await mkdtemp(join(tmpdir(), "keeper-program-"));
    const { default: ts } = await import("typescript");
    const source = new URL("./", import.meta.url);
    for (const name of await readdir(source)) {
      if (!/^[a-z]+\.ts$/.test(name)) continue;
      const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 };
      const { outputText } = ts.transpileModule(await readFile(new URL(name, source), "utf8"), { compilerOptions });
      await writeFile(join(program, name.replace(/ts$/, "js")), outputText);
    }
    await writeFile(join(program, "package.json"), '{ "type": "module" }');
    const sdk = createRequire(import.meta.url).resolve("@stellar/stellar-sdk");
    await symlink(sdk.slice(0, sdk.lastIndexOf("node_modules") + "node_modules".length), join(program, "node_modules"));
  });

  afterAll(() => rm(program, { recursive: true, force: true }));

  /** A program that asks for anything over the network ends here, so that a mistake cannot reach a real server. */
  const NO_NETWORK = 'globalThis.fetch = () => { console.log("ASKED THE NETWORK"); process.exit(9); };';

  /** A server that is healthy and knows the balance, and never answers anything about the contract. Every wait is a thousand times shorter. */
  const SILENT_SERVER = `
    globalThis.fetch = async (url, { body, signal }) => {
      if (String(url).includes("/accounts/")) return Response.json({ balances: [{ asset_type: "native", balance: "9000.0000000" }] });
      if (JSON.parse(body).method === "getHealth") return Response.json({ result: { status: "healthy", latestLedger: 400_000_000 } });
      const connection = setInterval(() => {}, 1000);
      return new Promise((_, reject) => signal?.addEventListener("abort", () => { clearInterval(connection); reject(signal.reason); }));
    };
    const { default: timers } = await import("node:timers/promises");
    const { setTimeout: sleep } = timers;
    timers.setTimeout = (ms, ...rest) => sleep(ms / 1000, ...rest);
    (await import("node:module")).syncBuiltinESMExports();
    const { timeout } = AbortSignal;
    AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms / 1000);
  `;

  /**
   * Everything the program says and its exit code, which is null if it did not end by itself and had to be stopped.
   * It sees none of our own settings, so a real key can never get in.
   */
  function start(args: string[], env: Record<string, string>, network = NO_NETWORK): Promise<{ code: number | null; output: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(network)}`, join(program, "main.js"), ...args], {
        env: { KEEPER_DEPLOYMENT: join(home, "deployment.json"), ...env },
      });
      const stopAfter = (ms: number) => setTimeout(() => child.kill(), ms);
      let output = "";
      let patience = stopAfter(8_000);
      child.stdout.on("data", (text) => {
        output += text;
        // The summary is the last thing it has to say.
        clearTimeout(patience);
        patience = stopAfter(2_000);
      });
      child.stderr.on("data", (text) => (output += text));
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(patience);
        resolve({ code, output });
      });
    });
  }

  it("ends with 1 and one plain text for each way it cannot start, and never shows a key", async () => {
    const other = OTHER_KEY.secret();
    const runs = await Promise.all([
      start([], {}),
      start(["post", "--data", data], {}),
      start(["post", "--data", data], { SYLOX_KEEPER_SECRET: other }),
      start(["post", "--data", data], { SYLOX_KEEPER_SECRET: `${other}\n` }),
    ]);
    const title = "## The keeper could not run\n\n";
    expect(runs.map(({ code }) => code)).toEqual([1, 1, 1, 1]);
    expect(runs[0]!.output).toContain(`${title}Usage:`);
    expect(runs[1]!.output).toBe(`${title}SYLOX_KEEPER_SECRET is not set, so nothing can be posted.\n\n`);
    expect(runs[2]!.output).toBe(`${title}The key in SYLOX_KEEPER_SECRET is for another account than the one the contract accepts hours from.\n\n`);
    expect(runs[3]!.output).toBe(`${title}invalid encoded string length: expected 56, got 57\n\n`);
    for (const { output } of runs) expect(output).not.toContain(other.slice(0, 20));
  });

  describe("with a server that never answers", () => {
    let run: Awaited<ReturnType<typeof start>> | undefined;

    beforeEach(async () => {
      if (run) return;
      // The SDK wants a contract id that could exist.
      const tracked_asset = { contract_id: Networks.Testnet.demoAsset.contract_id, classic_asset: USDC };
      await writeFile(join(home, "deployment.json"), deployment({ tracked_asset }));
      run = await start(["post", "--data", data], { SYLOX_KEEPER_SECRET: KEY.secret() }, SILENT_SERVER);
    });

    it("gives up and says so", () => {
      expect(run!.output).toContain("\nStopped early: the contract could not be read: the server did not answer in time. The next run tries again.\n");
      expect(run!.output).toContain("\nThe keeper's account holds 9000.00 XLM.\n");
    });

    // The question it gave up on is still open, and would keep the program running for about five more minutes.
    it("ends after that", () => {
      // Which code it is depends on the time of day.
      expect(run!.code).not.toBeNull();
    });
  });
});
