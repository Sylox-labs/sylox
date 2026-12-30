import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SignalSet } from "@sylox/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { formatHour } from "./hour.js";
import { TOKEN, hourWith, realHour, type Parts } from "./testing/hours.js";

const sdk = vi.hoisted(() => {
  const signals = vi.fn<(call: { asset: string; epoch: bigint }) => Promise<{ result: unknown }>>();
  return {
    signals,
    riskOracleClient: vi.fn((_network: unknown) => ({ signals })),
    testnet: {
      rpcUrl: "https://rpc.example",
      networkPassphrase: "Test SDF Network ; September 2015",
      contracts: { riskOracle: "the contract this version knows", eventRegistry: "the event registry" },
    },
  };
});
vi.mock("@sylox/sdk", () => ({ Networks: { Testnet: sdk.testnet }, riskOracleClient: sdk.riskOracleClient }));

let dir: string;
let first: string;
let second: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "sylox-recompute-"));
  first = await save("499604.json", realHour(499_604));
  second = await save("499605.json", realHour(499_605));
});
afterAll(() => rm(dir, { recursive: true, force: true }));
beforeEach(() => {
  sdk.riskOracleClient.mockClear();
  sdk.signals.mockReset().mockRejectedValue(new Error("this test did not expect a question to the contract"));
});

async function save(name: string, content: string | Uint8Array): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

/** Runs the tool inside this process. It does all its work while it is loaded, so each run loads it again. */
async function run(...args: string[]): Promise<{ out: unknown[]; err: unknown[]; code: unknown }> {
  const out: unknown[] = [];
  const err: unknown[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...all) => void out.push(...all));
  const error = vi.spyOn(console, "error").mockImplementation((...all) => void err.push(...all));
  const { argv, exitCode } = process;
  process.argv = ["node", "sylox-recompute", ...args];
  process.exitCode = undefined;
  vi.resetModules();
  try {
    await import("./cli.js");
    return { out, err, code: process.exitCode ?? 0 };
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    log.mockRestore();
    error.mockRestore();
  }
}

const failsWith = (message: unknown) => ({ out: [], err: [message], code: 1 });

const SECOND_HOUR = `USDC, the hour from 2026-12-29T21:00:00Z: 12 good price readings

Price            0.9997640
Low price        0.9997083
Sellable         1,478,694.7498672
Net redeemed     -34,542.4236190
Supply           399,464,543.2424691

As the contract stores them:
{
  "peg_ratio": "9997640",
  "peg_ratio_p10": "9997083",
  "liquidity_2pct": "14786947498672",
  "redemption_net": "-345424236190",
  "supply": "3994645432424691",
  "supply_change_bps": 0,
  "issuer_actions": {
    "auth_revocations": 0,
    "clawback_amount": "0",
    "clawbacks": 0,
    "flag_changes": 0
  }
}

Fingerprint of the file: 2e3cf967596d11b9822b3e71ddbefe32c5173075f5b65609f478465a5a0f9919`;

const USAGE = `Works out an hour's numbers again from its saved file.

Usage:
  sylox-recompute <file> [--previous <file of the hour before>]
  sylox-recompute <file> --check [--contract <id>]

--previous  Measures the change in supply against that hour, as the contract does.
--check     Compares the result with what the contract holds for this hour.
--contract  The contract to compare with, if not the one on testnet this version knows.`;

describe("the numbers of a file", () => {
  it("are printed for people and as the contract stores them, with the file's fingerprint", async () => {
    expect(await run(second)).toStrictEqual({ out: [SECOND_HOUR], err: [], code: 0 });
  });

  it("are worked out without asking anyone", async () => {
    await run(second, "--previous", first);
    expect(sdk.riskOracleClient).not.toHaveBeenCalled();
    expect(sdk.signals).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<Parts>, string[]]>([
    ["tiny", { supply: 1n, tokenReserve: 99n }, ["Sellable         0.0000001", "Net redeemed     0.0000000", "Supply           0.0000001"]],
    ["below zero", { issued: 12_345_678_901n, supply: 10n ** 12n }, ["Net redeemed     -1,234.5678901", "Supply           100,000.0000000"]],
    ["as large as they are today", { supply: 3_994_645_432_424_691n }, ["Supply           399,464,543.2424691"]],
  ])("are exact when they are %s", async (what, parts, lines) => {
    const { out } = await run(await save(`${what}.json`, formatHour(hourWith(parts))));
    expect(String(out[0]).split("\n")).toEqual(expect.arrayContaining(lines));
  });

  // A plain JavaScript number runs out of digits from 536,870,912 tokens on.
  it.each([
    [5_368_744_297_907_079n, "536,874,429.7907079"],
    [9_007_199_254_740_993n, "900,719,925.4740993"],
  ])("are exact when they are large: %i", async (supply, text) => {
    const { out } = await run(await save(`${supply}.json`, formatHour(hourWith({ supply }))));
    expect(String(out[0]).split("\n")).toContain(`Supply           ${text}`);
  });

  it("are replaced by the reason when there are none, which is an answer and not a failure", async () => {
    const text = formatHour(hourWith({ prices: [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n, null, null, null, null] }));
    const { out, err, code } = await run(await save("too-few.json", text));
    expect(String(out[0]).split("\n").slice(0, 4)).toStrictEqual([
      "USDC, the hour from 2026-12-29T20:00:00Z: 8 good price readings",
      "",
      "No numbers for this hour: only 8 of 12 price readings are good, and 9 are needed.",
      "",
    ]);
    expect(String(out[0]).split("\n")[4]).toMatch(/^Fingerprint of the file: [0-9a-f]{64}$/);
    expect({ err, code }).toStrictEqual({ err: [], code: 0 });
  });
});

describe("a file that is not a saved hour", () => {
  it("is refused, and the reason is given", async () => {
    const text = realHour(499_605);
    const file = await save("changed.json", text.replace("\n", "\r\n"));
    expect(await run(file)).toStrictEqual(failsWith("Not a valid saved hour: the file is not laid out the exact way it was saved."));
    expect(await run(await save("empty.json", ""))).toStrictEqual(failsWith("Not a valid saved hour: the file is not JSON."));
    expect(await run(await save("mark.json", `\uFEFF${text}`))).toStrictEqual(failsWith("Not a valid saved hour: the file is not JSON."));
  });

  // It is read as another letter, so the fingerprint given would not be the one of this file.
  it("is refused when it has a broken byte", async () => {
    const bytes = Buffer.from(realHour(499_605));
    bytes[bytes.indexOf('"USDC"') + 1] = 0xff;
    expect(await run(await save("broken.json", bytes))).toMatchObject({ out: [], code: 1 });
  });

  it("is refused when it is not there", async () => {
    const path = join(dir, "nothing.json");
    expect(await run(path)).toStrictEqual(failsWith(`ENOENT: no such file or directory, open '${path}'`));
  });
});

describe("--previous", () => {
  const changeOf = async (...args: string[]) => {
    const { out, err, code } = await run(...args);
    expect({ err, code }).toStrictEqual({ err: [], code: 0 });
    return Number(/"supply_change_bps": (-?\d+)/.exec(String(out[0]))?.[1]);
  };

  it("measures the change in supply against that hour", async () => {
    const hour = await save("hour.json", formatHour(hourWith({ hour: 499_605, supply: 1_004_000n })));
    const before = await save("before.json", formatHour(hourWith({ supply: 1_000_000n })));
    expect(await changeOf(hour)).toBe(0);
    expect(await changeOf(hour, "--previous", before)).toBe(40);
    expect(await changeOf("--previous", before, hour)).toBe(40);
  });

  it("gives the real hour's numbers", async () => {
    expect(await run(second, "--previous", first)).toStrictEqual({ out: [SECOND_HOUR], err: [], code: 0 });
  });

  const WRONG = "--previous is not the hour before this one, for the same token.";
  it.each<[string, number, (text: string) => string]>([
    ["two hours before", 499_603, (text) => text],
    ["the same hour", 499_605, (text) => text],
    ["the hour after", 499_606, (text) => text],
    ["the hour before for another token", 499_604, (text) => text.replace(TOKEN, TOKEN.replace("CBIE", "CBIF"))],
  ])("refuses %s", async (what, hour, change) => {
    const before = await save(`${what}.json`, change(formatHour(hourWith({ hour }))));
    expect(await run(second, "--previous", before)).toStrictEqual(failsWith(WRONG));
  });

  it("refuses an hour before that is not a saved hour", async () => {
    const before = await save("bad-before.json", realHour(499_604).trimEnd());
    expect(await run(second, "--previous", before)).toStrictEqual(failsWith("Not a valid saved hour: the file is not laid out the exact way it was saved."));
  });

  // For example from an empty variable in a script.
  it("refuses an empty name", async () => {
    expect(await run(second, "--previous", "")).toMatchObject({ out: [], code: 1 });
  });
});

describe("the arguments", () => {
  it.each<[string, () => string[]]>([
    ["nothing", () => []],
    ["two files", () => [second, first]],
    ["only an option", () => ["--check"]],
    ["--contract without --check, which would compare nothing", () => [second, "--contract", "another contract"]],
    ["an empty --contract without --check", () => [second, "--contract", ""]],
    ["--previous with --check, which looks at what the contract holds", () => [second, "--check", "--previous", first]],
  ])("%s gives the usage", async (_what, args) => {
    expect(await run(...args())).toStrictEqual(failsWith(USAGE));
  });

  it.each<[string, () => string[], RegExp]>([
    ["an option it does not know", () => [second, "--post"], /^Unknown option '--post'/],
    ["an option without its value", () => [second, "--previous"], /^Option '--previous <value>' argument missing/],
  ])("%s gives the reason", async (_what, args, reason) => {
    expect(await run(...args())).toStrictEqual({ out: [], err: [expect.stringMatching(reason)], code: 1 });
  });
});

describe("--check", () => {
  const filledIn = { endpoint: { tag: "Up", values: undefined }, posted_at: 1_798_581_930n, poster: "the keeper" } as const;
  const noActions = { auth_revocations: 0, clawback_amount: 0n, clawbacks: 0, flag_changes: 0 };
  const FIRST: SignalSet = {
    epoch: 499_604n,
    peg_ratio: 9_997_464n,
    peg_ratio_p10: 9_997_158n,
    liquidity_2pct: 14_786_654_559_595n,
    redemption_net: -344_484_843_670n,
    supply: 3_994_300_008_188_501n,
    supply_change_bps: 0,
    issuer_actions: noActions,
    inputs_hash: Buffer.from("ea484be71fe48de3a2e65b189656034de3da0ad8b4b155b28bea63455b926047", "hex"),
    ...filledIn,
  };
  const SECOND: SignalSet = {
    epoch: 499_605n,
    peg_ratio: 9_997_640n,
    peg_ratio_p10: 9_997_083n,
    liquidity_2pct: 14_786_947_498_672n,
    redemption_net: -345_424_236_190n,
    supply: 3_994_645_432_424_691n,
    supply_change_bps: 0,
    issuer_actions: noActions,
    inputs_hash: Buffer.from("2e3cf967596d11b9822b3e71ddbefe32c5173075f5b65609f478465a5a0f9919", "hex"),
    ...filledIn,
  };

  function contractHolds(...held: SignalSet[]): void {
    const hours = new Map(held.map((signals) => [signals.epoch, signals]));
    sdk.signals.mockImplementation(({ epoch }) => Promise.resolve({ result: hours.get(epoch) }));
  }

  it("says so when the contract holds exactly these numbers", async () => {
    contractHolds(FIRST, SECOND);
    const same = "The contract holds exactly these numbers for hour 499605, posted from exactly this file.";
    expect(await run(second, "--check")).toStrictEqual({ out: [`${SECOND_HOUR}\n\n${same}`], err: [], code: 0 });
  });

  it("asks the contract on testnet for this hour and the one before", async () => {
    contractHolds(FIRST, SECOND);
    await run(second, "--check");
    expect(sdk.riskOracleClient.mock.calls).toStrictEqual([[sdk.testnet]]);
    expect(sdk.signals).toHaveBeenCalledTimes(2);
    expect(sdk.signals).toHaveBeenCalledWith({ asset: TOKEN, epoch: 499_605n });
    expect(sdk.signals).toHaveBeenCalledWith({ asset: TOKEN, epoch: 499_604n });
  });

  it("asks another contract with --contract, and changes nothing else", async () => {
    contractHolds(FIRST, SECOND);
    expect((await run(second, "--check", "--contract", "another contract")).code).toBe(0);
    expect(sdk.riskOracleClient.mock.calls).toStrictEqual([
      [{ ...sdk.testnet, contracts: { riskOracle: "another contract", eventRegistry: "the event registry" } }],
    ]);
  });

  it("does not take an empty --contract for the usual one", async () => {
    sdk.signals.mockRejectedValue(new Error("Invalid contract ID"));
    expect(await run(second, "--check", "--contract", "")).toStrictEqual(failsWith("Invalid contract ID"));
    expect(sdk.riskOracleClient.mock.calls).toStrictEqual([[{ ...sdk.testnet, contracts: { riskOracle: "", eventRegistry: "the event registry" } }]]);
  });

  it("fails when one digit of the file was changed, even one that no number depends on", async () => {
    contractHolds(FIRST, SECOND);
    const text = realHour(499_605).replace('"xlm_reserve": "1019280143986340"', '"xlm_reserve": "1019280143986341"');
    expect(await run(await save("one-digit.json", text), "--check")).toStrictEqual(
      failsWith("The contract holds something else for hour 499605: inputs_hash."),
    );
  });

  it.each<[string, Partial<SignalSet>, string]>([
    ["another price", { peg_ratio: 9_997_641n }, "peg_ratio"],
    ["another supply", { supply: 3_994_645_432_424_692n }, "supply"],
    ["numbers from another file", { inputs_hash: FIRST.inputs_hash }, "inputs_hash"],
    ["another count of freezes", { issuer_actions: { ...noActions, auth_revocations: 1 } }, "auth_revocations"],
    ["several other things", { peg_ratio_p10: 0n, redemption_net: 0n }, "peg_ratio_p10, redemption_net"],
  ])("fails when the contract holds %s", async (_what, change, names) => {
    contractHolds(FIRST, { ...SECOND, ...change });
    expect(await run(second, "--check")).toStrictEqual(failsWith(`The contract holds something else for hour 499605: ${names}.`));
  });

  it("fails when the contract holds nothing for the hour", async () => {
    contractHolds(FIRST);
    expect(await run(second, "--check")).toStrictEqual(failsWith("The contract holds nothing for hour 499605."));
  });

  it("says so when the file gives no numbers and the contract rightly holds nothing", async () => {
    const file = await save("no-numbers-anywhere.json", formatHour(hourWith({ hour: 499_605, supply: 0n })));
    contractHolds(FIRST);
    const { out, err, code } = await run(file, "--check");
    expect({ err, code }).toStrictEqual({ err: [], code: 0 });
    const lines = String(out[0]).split("\n");
    expect(lines[2]).toBe("No numbers for this hour: the supply is zero.");
    expect(lines.at(-1)).toBe("The contract holds nothing for hour 499605 either.");
  });

  it("fails when the file gives no numbers and the contract holds some", async () => {
    const file = await save("no-numbers.json", formatHour(hourWith({ hour: 499_605, supply: 0n })));
    contractHolds(FIRST, SECOND);
    expect(await run(file, "--check")).toStrictEqual(failsWith("This file gives no numbers, and still the contract holds some for its hour."));
  });

  it("fails with the reason when the contract cannot be asked", async () => {
    sdk.signals.mockRejectedValue(new Error("fetch failed"));
    expect(await run(second, "--check")).toStrictEqual(failsWith("fetch failed"));
    // The SDK sometimes throws a server's answer as it came, which is not an Error.
    const answer = { code: -32600, message: "epoch is too old" };
    sdk.signals.mockRejectedValue(answer);
    expect(await run(second, "--check")).toStrictEqual(failsWith(answer));
  });

  describe("with a supply that moved a little by itself", () => {
    const text = `${JSON.stringify(hourWith({ hour: 499_605, supply: 1_004_000n }), null, 2)}\n`;
    const posted = (change: number, more: Partial<SignalSet> = {}): SignalSet => ({
      ...SECOND,
      peg_ratio: 10_000_000n,
      peg_ratio_p10: 10_000_000n,
      liquidity_2pct: 0n,
      redemption_net: 0n,
      supply: 1_004_000n,
      supply_change_bps: change,
      inputs_hash: createHash("sha256").update(text).digest(),
      ...more,
    });
    const before = (supply: bigint): SignalSet => ({ ...FIRST, supply });
    let file: string;
    beforeAll(async () => {
      file = await save("supply.json", text);
    });

    it.each<[string, SignalSet[]]>([
      ["measured against the hour before", [before(1_000_000n), posted(40)]],
      ["measured within the hour, because the one before came later", [before(1_000_000n), posted(0)]],
      ["measured within the hour, because there is none before", [posted(0)]],
      ["measured within the hour, because the one before is too far off", [before(900_000n), posted(0)]],
    ])("accepts a change that was %s", async (_what, held) => {
      contractHolds(...held);
      expect((await run(file, "--check")).err).toStrictEqual([]);
    });

    it.each<[string, SignalSet[], string]>([
      ["neither of the two", [before(1_000_000n), posted(39)], "supply_change_bps"],
      ["measured against an hour the contract does not hold", [posted(40)], "supply_change_bps"],
      ["measured against an hour that is too far off", [before(900_000n), posted(1_155)], "supply_change_bps"],
      ["right against the hour before, next to a wrong price", [before(1_000_000n), posted(40, { peg_ratio: 1n })], "peg_ratio"],
      ["right within the hour, next to a wrong price", [before(1_000_000n), posted(0, { peg_ratio: 1n })], "peg_ratio"],
    ])("names only what is wrong when the change is %s", async (_what, held, names) => {
      contractHolds(...held);
      expect(await run(file, "--check")).toStrictEqual(failsWith(`The contract holds something else for hour 499605: ${names}.`));
    });

    it("says why the contract holds nothing when the supply is too far off from the hour before", async () => {
      contractHolds(before(900_000n));
      const { out, err, code } = await run(file, "--check");
      expect({ err, code }).toStrictEqual({ err: [], code: 0 });
      expect(out[0]).toContain("No numbers for this hour: the supply moved by more than 0.5% with no issuing or redeeming to explain it.");
      expect(out[0]).toMatch(/The contract holds nothing for hour 499605 either\.$/);
    });

    it.each([
      ["the supply is close to the hour before", [before(1_000_000n)]],
      ["there is no hour before", []],
    ])("fails when the contract holds nothing and %s", async (_what, held) => {
      contractHolds(...held);
      expect(await run(file, "--check")).toStrictEqual(failsWith("The contract holds nothing for hour 499605."));
    });

    // Within the hour itself it is 0.
    it("prints the change that the contract holds", async () => {
      contractHolds(before(1_000_000n), posted(40));
      expect((await run(file, "--check")).out[0]).toContain('"supply_change_bps": 40');
    });
  });
});

describe("the compiled tool, run on its own", { timeout: 20_000 }, () => {
  const TOOL = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  // A machine set to German writes numbers in another way. The tool has to print the same everywhere.
  const env = { PATH: process.env.PATH, LC_ALL: "de_DE.UTF-8" };
  const tool = (...args: string[]) =>
    new Promise<{ out: string; err: string; code: number | null }>((resolve) => {
      const child = execFile(process.execPath, [TOOL, ...args], { env }, (_error, out, err) => resolve({ out, err, code: child.exitCode }));
    });

  it.concurrent("prints a file's numbers", async ({ expect }) => {
    expect(await tool(second, "--previous", first)).toStrictEqual({ out: `${SECOND_HOUR}\n`, err: "", code: 0 });
  });

  it.concurrent("fails for a file that is not in the exact form", async ({ expect }) => {
    const file = await save("other-line-ends.json", realHour(499_605).replaceAll("\n", "\r\n"));
    expect(await tool(file)).toStrictEqual({
      out: "",
      err: "Not a valid saved hour: the file is not laid out the exact way it was saved.\n",
      code: 1,
    });
  });

  it.concurrent("fails with the usage when it gets no file", async ({ expect }) => {
    expect(await tool()).toStrictEqual({ out: "", err: `${USAGE}\n`, code: 1 });
  });
});
