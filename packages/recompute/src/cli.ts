#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Networks, riskOracleClient } from "@sylox/sdk";
import { differences } from "./compare.js";
import { parseHour } from "./hour.js";
import { SCALE } from "./rules.js";
import { goodReadings, inputsHash, signalsFor, type Signals, type Verdict } from "./signals.js";

const USAGE = `Works out an hour's numbers again from its saved file.

Usage:
  sylox-recompute <file> [--previous <file of the hour before>]
  sylox-recompute <file> --check [--contract <id>]

--previous  Measures the change in supply against that hour, as the contract does.
--check     Compares the result with what the contract holds for this hour.
--contract  The contract to compare with, if not the one on testnet this version knows.`;

const asText = (_name: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value);

/** Every digit, such as "-1,234.5678901". A plain number would run out of them above 500 million. */
function amount(value: bigint): string {
  const size = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${(size / SCALE).toLocaleString("en-US")}.${(size % SCALE).toString().padStart(7, "0")}`;
}

function describe(signals: Signals): string {
  return [
    `Price            ${amount(signals.peg_ratio)}`,
    `Low price        ${amount(signals.peg_ratio_p10)}`,
    `Sellable         ${amount(signals.liquidity_2pct)}`,
    `Net redeemed     ${amount(signals.redemption_net)}`,
    `Supply           ${amount(signals.supply)}`,
    "",
    "As the contract stores them:",
    JSON.stringify(signals, asText, 2),
  ].join("\n");
}

/** Compares the file with what the contract holds, and gives back what they share: the same numbers, or none. */
async function check(file: string, contract: string | undefined): Promise<Verdict> {
  const hour = parseHour(file);
  const network = contract !== undefined ? { ...Networks.Testnet, contracts: { ...Networks.Testnet.contracts, riskOracle: contract } } : Networks.Testnet;
  const client = riskOracleClient(network);
  const read = async (epoch: number) => (await client.signals({ asset: hour.token, epoch: BigInt(epoch) })).result ?? null;
  const [held, before] = await Promise.all([read(hour.hour), read(hour.hour - 1)]);
  if (!held) {
    const verdict = signalsFor(hour, before?.supply ?? null);
    if (verdict.ok) throw new Error(`The contract holds nothing for hour ${hour.hour}.`);
    return verdict;
  }

  // The change in supply was measured against the hour before if that one had been posted by then, and
  // otherwise within the hour itself. The contract does not say which, so either one is right.
  const results = [before?.supply ?? null, null].flatMap((supply) => {
    const verdict = signalsFor(hour, supply);
    return verdict.ok ? [{ signals: verdict.signals, wrong: differences(held, verdict.signals, inputsHash(file)) }] : [];
  });
  const closest = results.sort((a, b) => a.wrong.length - b.wrong.length)[0];
  if (!closest) throw new Error("This file gives no numbers, and still the contract holds some for its hour.");
  if (closest.wrong.length > 0) throw new Error(`The contract holds something else for hour ${hour.hour}: ${closest.wrong.join(", ")}.`);
  return { ok: true, signals: closest.signals };
}

async function run(args: string[]): Promise<string> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { previous: { type: "string" }, check: { type: "boolean", default: false }, contract: { type: "string" } },
  });
  const [path, ...others] = positionals;
  // --previous goes with a calculation, and --contract with a check.
  const mixedUp = values.check ? values.previous !== undefined : values.contract !== undefined;
  if (!path || others.length > 0 || mixedUp) throw new Error(USAGE);
  const file = await readFile(path, "utf8");
  const hour = parseHour(file);
  let previous: bigint | null = null;
  if (values.previous !== undefined) {
    const before = parseHour(await readFile(values.previous, "utf8"));
    if (before.hour !== hour.hour - 1 || before.token !== hour.token) throw new Error("--previous is not the hour before this one, for the same token.");
    previous = BigInt(before.supply);
  }
  const verdict = values.check ? await check(file, values.contract) : signalsFor(hour, previous);
  const title = `${hour.asset.split(":")[0]}, the hour from ${hour.starts}: ${goodReadings(hour).length} good price readings`;
  const fingerprint = `Fingerprint of the file: ${Buffer.from(inputsHash(file)).toString("hex")}`;
  const result = verdict.ok ? describe(verdict.signals) : `No numbers for this hour: ${verdict.why}.`;
  const lines = [title, "", result, "", fingerprint];
  if (values.check) {
    lines.push("", verdict.ok ? `The contract holds exactly these numbers for hour ${hour.hour}, posted from exactly this file.` : `The contract holds nothing for hour ${hour.hour} either.`);
  }
  return lines.join("\n");
}

try {
  console.log(await run(process.argv.slice(2)));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
