import { SCALE, signalsFor, startOfHour, type HourFile, type Signals } from "@sylox/recompute";
import type { MeasureReport } from "./measure.js";
import { xlm, type PostReport } from "./post.js";

/** The summary GitHub shows for a run, for someone who has never seen the code. */

const when = (hour: number) => `${startOfHour(hour).slice(0, 10)} ${startOfHour(hour).slice(11, 16)} UTC`;
const whole = (amount: bigint) => (amount / SCALE).toLocaleString("en-US");
const price = (ratio: bigint) => (Number(ratio) / Number(SCALE)).toFixed(6);

const numbersHeader = (name: string) => [`| Hour from | Price in USD | Sellable ${name} | Net redeemed ${name} | Supply of ${name} |`, "| --- | --- | --- | --- | --- |"];
const numbersRow = (hour: number, s: Signals) =>
  `| ${when(hour)} | ${price(s.peg_ratio)} | ${whole(s.liquidity_2pct)} | ${whole(s.redemption_net)} | ${whole(s.supply)} |`;

function behindLine(behind: number | null, what: string): string {
  if (behind === null) return `No hour has been ${what} yet.`;
  return behind === 0 ? `The newest closed hour is ${what}.` : `The newest ${what} hour is ${behind} ${behind === 1 ? "hour" : "hours"} behind.`;
}

const MAX_REASON = 300;

/** Reasons name an hour by its number, as the files and the contract do. A reader also needs to know when that was. */
const withTimes = (text: string) => text.replace(/\bhour (\d{6})\b/gi, (name, hour) => `${name} (${when(Number(hour))})`);

/** A reason as one short sentence. Some are a server's or the contract's own words, which can have any length and any number of lines. */
function sentence(why: string): string {
  const line = withTimes(why.replace(/\s+/g, " ").trim());
  return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON)} (cut off here).` : line.replace(/\.?$/, ".");
}

/** Many hours in a row usually fail for one reason, so each reason is given once. */
function reasons(hours: { hour: number; why: string }[]): string[] {
  const byReason = new Map<string, number[]>();
  for (const { hour, why } of hours) byReason.set(why, [...(byReason.get(why) ?? []), hour]);
  return [...byReason].map(([why, list]) => {
    const newest = when(Math.max(...list));
    return `- ${list.length === 1 ? newest : `${list.length} hours, the newest ${newest}`}: ${sentence(why)}`;
  });
}

const forAPerson = (texts: string[]) => (texts.length > 0 ? ["**Someone has to look at this:**", "", ...texts.map((text) => `- ${sentence(text)}`), ""] : []);

function savedRow(file: HourFile): string {
  const verdict = signalsFor(file, null);
  return verdict.ok ? numbersRow(file.hour, verdict.signals) : `| ${when(file.hour)} | no numbers: ${verdict.why} | | | |`;
}

export function describeMeasure(name: string, report: MeasureReport): string[] {
  const lines = [`## Reading ${name}`, "", behindLine(report.behind, "saved"), ""];
  if (report.saved.length > 0) lines.push(...numbersHeader(name), ...report.saved.map(savedRow), "");
  const alone = report.saved.filter((file) => file.servers.events.length < 2 || file.servers.history.length < 2);
  if (alone.length > 0) lines.push(`${alone.length} of these came from one server, because the other gave no usable answer.`, "");
  if (report.missing.length > 0) lines.push("Not read this time. The next run tries again:", "", ...reasons(report.missing), "");
  if (report.left > 0) lines.push(`${report.left} older ${report.left === 1 ? "hour is" : "hours are"} left for the next runs.`, "");
  lines.push(...forAPerson(report.needsPerson));
  return lines;
}

export function describePost(name: string, report: PostReport, balance: bigint | null, minimumBalance: bigint): string[] {
  const lines = [`## Posting ${name}`, ""];
  if (!report.posting) {
    const { trial } = report;
    lines.push(`This was a trial, so nothing was sent.${trial ? ` The contract would take the hour of ${when(trial.hour)}, for at most ${xlm(trial.maxFee)} XLM.` : ""}`, "");
  } else if (report.behind !== null || !report.problem) {
    // Otherwise the contract could not be read, so nobody knows what it holds.
    lines.push(behindLine(report.behind, "posted"), "");
  }
  if (report.posted.length > 0) {
    const cost = report.posted.reduce((sum, post) => sum + post.cost, 0n);
    lines.push(...numbersHeader(name), ...report.posted.map((post) => numbersRow(post.hour, post.signals)), "", `This cost ${xlm(cost)} XLM.`, "");
  }
  if (report.withoutNumbers.length > 0) lines.push("Saved, but with no numbers to post:", "", ...reasons(report.withoutNumbers), "");
  if (report.left > 0) lines.push(`${report.left} newer ${report.left === 1 ? "hour is" : "hours are"} left for the next runs.`, "");
  if (report.problem) lines.push(`Stopped early: ${sentence(report.problem)} The next run tries again.`, "");
  lines.push(...forAPerson(report.needsPerson));
  if (balance === null) {
    lines.push("The balance of the keeper's account could not be read this time.", "");
  } else {
    const low = balance < minimumBalance ? `, which is under ${xlm(minimumBalance)}. It has to be filled up` : "";
    lines.push(`The keeper's account holds ${xlm(balance)} XLM${low}.`, "");
  }
  return lines;
}
