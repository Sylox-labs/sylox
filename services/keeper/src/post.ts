import { SCALE, differences, inputsHash, signalsFor, type Signals } from "@sylox/recompute";
import type { TokenSource } from "./config.js";
import { WIPED } from "./history.js";
import { Refused, atHand, type HeldNumbers, type Oracle } from "./oracle.js";
import { MAX_HOURS_PER_RUN, hoursBehind, hoursToPost } from "./plan.js";
import { isSaved, readHour, savedHours } from "./store.js";

/** XLM has the same number of decimals as the contract's fixed point. */
const XLM = SCALE;
/** An hour normally costs well under 1 XLM. Now and then the ledger asks far more, and then the hour can wait. */
export const MAX_FEE_PER_POST = 50n * XLM;
/** For one token. A second one gets as much again. */
export const MAX_SPEND_PER_RUN = 100n * XLM;

export interface PostReport {
  /** False in a trial, which sends nothing. */
  posting: boolean;
  posted: { hour: number; signals: Signals; cost: bigint }[];
  /** Saved hours that have no numbers to post, and why. */
  withoutNumbers: { hour: number; why: string }[];
  /** In a trial: what the contract would do with the newest hour. */
  trial: { hour: number; maxFee: bigint } | null;
  /** How many hours the newest hour that we posted is behind, or null when there is none or that is not known. */
  behind: number | null;
  /** Hours left for the next run, because this run had enough to do. */
  left: number;
  /** Why this run stopped before it was done. The next run tries again. */
  problem: string | null;
  /** Things that waiting does not fix. */
  needsPerson: string[];
}

/** What the contract's answer means, and whether the other hours would get the same one. */
const REFUSALS: Record<number, { why: string; stop: boolean }> = {
  4: { why: "the contract is paused", stop: true },
  100: { why: "the contract does not follow this token", stop: true },
  101: { why: "the contract does not accept hours from this account", stop: true },
  103: { why: "the contract says it was posted before, and does not show it", stop: false },
  104: { why: "the contract did not accept its numbers", stop: false },
  115: { why: "it was already posted in five-minute pieces", stop: false },
};
/** The hour got too old while we were posting. */
const TOO_LATE = 102;
const ALREADY_POSTED = 103;

export function messageOf(error: unknown): string {
  // The SDK sometimes throws a server's answer as it came, which is not an Error.
  const message = typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
  // It says this whenever it cannot read the account, also when only the server was out of reach.
  return message.startsWith("Account not found") ? "the keeper's account could not be read" : message;
}

const isSame = (a: HeldNumbers, b: HeldNumbers) => (Object.keys(b) as (keyof HeldNumbers)[]).every((name) => a[name] === b[name]);

/**
 * Compares every hour that the contract shows with our file for it. An
 * hour is saved before it is posted, so one with other numbers, or with no
 * file, can only come from somebody else who has the keeper's key. After a
 * break in posting, the contract still shows the hours from before it.
 */
async function compareWithSaved(token: TokenSource, dataDir: string, posted: ReadonlyMap<number, HeldNumbers>) {
  const foreign: number[] = [];
  const changed: string[] = [];
  for (const [hour, held] of [...posted].sort(([a], [b]) => a - b)) {
    if (hour < token.firstHour) continue;
    if (!(await isSaved(dataDir, token.folder, hour))) {
      foreign.push(hour);
      continue;
    }
    const read = await readHour(dataDir, token, hour);
    if (!read.ok) {
      changed.push(read.why);
      continue;
    }
    // The hour before only matters for the change in supply, which is not one of these numbers.
    const verdict = signalsFor(read.file, null);
    if (!verdict.ok || !isSame(held, atHand(verdict.signals))) foreign.push(hour);
  }
  return { foreign, changed };
}

/** Whether the contract shows an hour by now. When that cannot be read, the next run finds out. */
const showsNow = (oracle: Oracle, hour: number) =>
  oracle.postedHours().then(
    (hours) => hours.has(hour),
    () => true,
  );

/**
 * Posts every saved hour that the contract does not have yet, oldest first,
 * and reads each one back. With `trial` it only asks the contract whether
 * it would take the newest one, which needs no key and changes nothing.
 * `latestLedger` is the newest one of the server that `oracle` talks to.
 */
export async function postToken(
  oracle: Oracle,
  token: TokenSource,
  dataDir: string,
  clock: () => number,
  options: { trial: boolean; latestLedger: number },
): Promise<PostReport> {
  const report: PostReport = { posting: !options.trial, posted: [], withoutNumbers: [], trial: null, behind: null, left: 0, problem: null, needsPerson: [] };
  const saved = await savedHours(dataDir, token.folder);
  let posted: Map<number, HeldNumbers>;
  try {
    posted = await oracle.postedHours();
  } catch (error) {
    report.problem = `the contract could not be read: ${messageOf(error)}`;
    return report;
  }

  // A trial posts nothing, and its folder may hold only what somebody just read. That can differ a little from what was posted.
  const { foreign, changed } = options.trial ? { foreign: [], changed: [] } : await compareWithSaved(token, dataDir, posted);
  report.needsPerson.push(...changed);
  const behind = () => hoursBehind(clock(), [...posted.keys()].filter((hour) => hour >= token.firstHour && !foreign.includes(hour)));
  if (foreign.length > 0) {
    // The score counts those hours as well. Without new ones it goes out of date, which is better than a wrong one.
    const which = foreign.length === 1 ? `hour ${foreign[0]}` : `${foreign.length} hours, up to hour ${foreign.at(-1)}`;
    report.needsPerson.push(`The contract holds numbers for ${which} that are not in our files. Somebody else may be posting with the keeper's key, so nothing was posted.`);
    report.behind = behind();
    return report;
  }

  const due = hoursToPost(clock(), token.firstHour, saved, new Set(posted.keys()));
  const hours = options.trial ? due.slice(-1) : due;
  let spent = 0n;

  for (const [i, hour] of hours.entries()) {
    // Only hours that were posted count, so that others can never hold up the newer ones.
    if (report.posted.length === MAX_HOURS_PER_RUN) {
      report.left = hours.length - i;
      break;
    }
    const read = await readHour(dataDir, token, hour);
    if (!read.ok) {
      report.needsPerson.push(read.why);
      continue;
    }
    // After a wipe, ledgers count from 1 again and new contracts can get the address of the old ones. Hours from before it are not theirs.
    if (read.file.ledgers.last > options.latestLedger) {
      report.needsPerson.push(WIPED);
      break;
    }
    const verdict = signalsFor(read.file, posted.get(hour - 1)?.supply ?? null);
    if (!verdict.ok) {
      report.withoutNumbers.push({ hour, why: verdict.why });
      continue;
    }
    const { signals } = verdict;
    const hash = inputsHash(read.text);

    try {
      if (await oracle.wasOverturned(hour)) {
        report.needsPerson.push(`Hour ${hour} was posted before and lost a dispute, so its numbers have to be looked at first.`);
        continue;
      }
      const prepared = await oracle.prepare(hour, signals, hash);
      if (options.trial) {
        report.trial = { hour, maxFee: prepared.maxFee };
        break;
      }
      if (prepared.maxFee > MAX_FEE_PER_POST) {
        report.problem = `hour ${hour} could cost up to ${xlm(prepared.maxFee)} XLM, and the limit is ${xlm(MAX_FEE_PER_POST)}`;
        break;
      }
      if (spent + prepared.maxFee > MAX_SPEND_PER_RUN) {
        report.problem = `this run reached its limit of ${xlm(MAX_SPEND_PER_RUN)} XLM`;
        break;
      }
      // Whatever sending says, what the contract holds afterwards decides. An answer can get lost on the way back.
      let sending: string | null = null;
      const cost = await prepared.send().catch((error: unknown) => {
        sending = messageOf(error);
        return prepared.maxFee;
      });
      spent += cost;
      const held = await oracle.landed(hour);
      if (!held) {
        report.problem = `hour ${hour} was sent and the contract does not have it: ${sending ?? "no reason was given"}`;
        break;
      }
      const different = differences(held, signals, hash);
      if (different.length > 0) {
        report.needsPerson.push(`The contract holds other numbers for hour ${hour} than we sent: ${different.join(", ")}.`);
        break;
      }
      posted.set(hour, atHand(signals));
      report.posted.push({ hour, signals, cost });
    } catch (error) {
      if (!(error instanceof Refused)) {
        report.problem = `hour ${hour}: ${messageOf(error)}`;
        break;
      }
      if (error.code === TOO_LATE) continue;
      // It can have been posted while we were busy. Then the next run compares it with our file.
      if (error.code === ALREADY_POSTED && (await showsNow(oracle, hour))) continue;
      const refusal = REFUSALS[error.code] ?? { why: error.message, stop: true };
      report.needsPerson.push(`Hour ${hour} was refused: ${refusal.why}.`);
      if (refusal.stop) break;
    }
  }

  report.behind = behind();
  return report;
}

/** An amount of XLM with every digit that counts, and at least two, such as "0.12". Rounding could make it look like the limit next to it. */
export function xlm(amount: bigint): string {
  return `${amount / XLM}.${(amount % XLM).toString().padStart(7, "0").replace(/0{1,5}$/, "")}`;
}
