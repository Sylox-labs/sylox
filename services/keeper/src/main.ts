import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { SCALE } from "@sylox/recompute";
import { units, understand } from "./answers.js";
import { loadConfig, type KeeperConfig, type Server } from "./config.js";
import { measureToken } from "./measure.js";
import { ServerProblem, publicHttp, type Http } from "./net.js";
import { riskOracle, signerFrom } from "./oracle.js";
import { serversToPostThrough, shouldEmail, shouldEmailAboutBalance, type Trouble } from "./plan.js";
import { messageOf, postToken } from "./post.js";
import { describeMeasure, describePost } from "./report.js";

const USAGE = `Usage:
  keeper measure --data <folder with saved hours> --out <folder for new hours>
  keeper post --data <folder with saved hours> [--trial]

"post" signs with the key in SYLOX_KEEPER_SECRET. With --trial it needs no key and sends nothing.`;

const MINIMUM_BALANCE = 500n * SCALE;

/** What a command found, and whether the run should fail so that GitHub sends an email. */
interface Outcome {
  lines: string[];
  email: boolean;
}

const troubleOf = (needsPerson: string[], temporary: boolean): Trouble => (needsPerson.length > 0 ? "person" : temporary ? "temporary" : "none");
const clock = () => Math.floor(Date.now() / 1000);

async function measure(config: KeeperConfig, http: Http, data: string, out: string): Promise<Outcome> {
  const outcome: Outcome = { lines: [], email: false };
  let files = 0;
  for (const token of config.tokens) {
    const now = clock();
    const report = await measureToken(http, config, token, { data, out }, now);
    files += report.saved.length + report.noted;
    outcome.lines.push(...describeMeasure(token.folder.toUpperCase(), report));
    outcome.email ||= shouldEmail(now, report.behind, troubleOf(report.needsPerson, report.missing.length > 0), report.left);
  }
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `files=${files}\n`);
  return outcome;
}

/** The first of these servers that is up, because posting talks to one server at a time, and its newest ledger. With none up, the reasons. */
async function healthyServer(http: Http, servers: readonly Server[]): Promise<{ server: Server; latestLedger: number } | string> {
  const problems: string[] = [];
  for (const server of servers) {
    try {
      const { status, latestLedger } = (await http.rpc(server, "getHealth", {})) as { status?: unknown; latestLedger?: unknown };
      if (status === "healthy" && typeof latestLedger === "number") return { server, latestLedger };
      problems.push(`${server.name} is not healthy`);
    } catch (error) {
      if (!(error instanceof ServerProblem)) throw error;
      problems.push(error.message);
    }
  }
  return problems.join("; ");
}

async function balanceOf(http: Http, servers: readonly Server[], account: string): Promise<bigint | null> {
  for (const server of servers) {
    try {
      const { body } = await http.get(server, `/accounts/${account}`);
      return understand(server, "the keeper's account", () => {
        const { balances } = body as { balances: { asset_type: string; balance: string }[] };
        return units(balances.find((entry) => entry.asset_type === "native")?.balance);
      });
    } catch (error) {
      if (!(error instanceof ServerProblem)) throw error;
    }
  }
  return null;
}

async function post(config: KeeperConfig, http: Http, data: string, trial: boolean): Promise<Outcome> {
  const { network, keeper } = config;
  const secret = process.env.SYLOX_KEEPER_SECRET;
  if (!trial && !secret) throw new Error("SYLOX_KEEPER_SECRET is not set, so nothing can be posted.");
  const signer = trial ? undefined : signerFrom(secret!, network.networkPassphrase);
  if (signer && signer.publicKey !== keeper) throw new Error("The key in SYLOX_KEEPER_SECRET is for another account than the one the contract accepts hours from.");

  const healthy = await healthyServer(http, serversToPostThrough(clock(), config.eventServers));
  if (typeof healthy === "string") {
    const lines = ["## Posting", "", `Nothing was posted, because no server could be asked: ${healthy}. The next run tries again.`, ""];
    return { lines, email: !trial && shouldEmail(clock(), null, "temporary", 0) };
  }
  const outcome: Outcome = { lines: [], email: false };
  for (const token of config.tokens) {
    const oracle = riskOracle({ ...network, rpcUrl: healthy.server.url }, token.contract, keeper, signer);
    const report = await postToken(oracle, token, data, clock, { trial, latestLedger: healthy.latestLedger });
    const balance = await balanceOf(http, config.historyServers, keeper);
    const now = clock();
    outcome.lines.push(...describePost(token.folder.toUpperCase(), report, balance, MINIMUM_BALANCE));
    // A trial is run by hand, by somebody who sees the result.
    if (trial) continue;
    outcome.email ||= shouldEmail(now, report.behind, troubleOf(report.needsPerson, report.problem !== null), report.left);
    outcome.email ||= balance !== null && shouldEmailAboutBalance(now, balance, MINIMUM_BALANCE);
  }
  return outcome;
}

async function run(args: string[]): Promise<Outcome> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { data: { type: "string" }, out: { type: "string" }, trial: { type: "boolean", default: false } },
  });
  const [command, ...others] = positionals;
  const config = await loadConfig(process.env);
  if (command === "measure" && values.data && values.out && others.length === 0) return measure(config, publicHttp(), values.data, values.out);
  if (command === "post" && values.data && others.length === 0) return post(config, publicHttp(), values.data, values.trial);
  throw new Error(USAGE);
}

const { lines, email } = await run(process.argv.slice(2)).catch((error: unknown) => ({
  lines: ["## The keeper could not run", "", messageOf(error), ""],
  email: true,
}));
const summary = lines.join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
// A question that a silent server never answered would otherwise keep the program running for minutes.
process.exit(email ? 1 : 0);
