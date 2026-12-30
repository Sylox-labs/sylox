import { HOUR_SECS, MAX_LANDING_SECS } from "@sylox/recompute";

/**
 * What to do and when, worked out from the time and from what is already
 * saved or posted. Nothing here reads or sends anything.
 */

/** The contract takes an hour until this long after it closed. */
export const WINDOW_SECS = 72 * HOUR_SECS;

/** Leaves time for a transaction to reach the ledger before the contract stops taking its hour. */
const POSTING_MARGIN_SECS = 120;

/**
 * A long catch-up is spread over several runs. For this many hours even a
 * server that takes four seconds to answer is fast enough to be asked about
 * every one, so that two servers check each other on all of them.
 */
export const MAX_HOURS_PER_RUN = 12;

export const closesAt = (hour: number) => (hour + 1) * HOUR_SECS;

/** The newest hour that can be read: its last price can land up to two minutes after it closes. */
export const newestReadable = (now: number) => Math.floor((now - MAX_LANDING_SECS) / HOUR_SECS) - 1;

/** How many hours the newest of these is behind the newest closed one, or null when there are none. */
export function hoursBehind(now: number, hours: readonly number[]): number | null {
  return hours.length > 0 ? newestReadable(now) - Math.max(...hours) : null;
}

/** Every hour that can still be posted, newest first. */
function hoursInWindow(now: number, firstHour: number, margin = 0): number[] {
  const hours: number[] = [];
  for (let hour = newestReadable(now); hour >= firstHour && now + margin - closesAt(hour) <= WINDOW_SECS; hour--) hours.push(hour);
  return hours;
}

/** The hours still to be read, newest first. */
export function hoursToRead(now: number, firstHour: number, saved: ReadonlySet<number>): number[] {
  return hoursInWindow(now, firstHour).filter((hour) => !saved.has(hour));
}

/**
 * The ones of these hours that one run reads. The newest is always one of
 * them, so that the score is up to date again first. In the first half of
 * an hour the others are the newest too, and in the second half they are
 * the oldest: those get too old next, and a dozen newer ones that nobody
 * can read would keep them waiting until then.
 */
export function hoursForOneRun(now: number, toRead: readonly number[]): number[] {
  if (firstRunOfHour(now) || toRead.length <= MAX_HOURS_PER_RUN) return toRead.slice(0, MAX_HOURS_PER_RUN);
  return [...toRead.slice(0, 1), ...toRead.slice(1 - MAX_HOURS_PER_RUN)];
}

/** The saved hours still to be posted, oldest first. */
export function hoursToPost(now: number, firstHour: number, saved: ReadonlySet<number>, posted: ReadonlySet<number>): number[] {
  return hoursInWindow(now, firstHour, POSTING_MARGIN_SECS)
    .filter((hour) => saved.has(hour) && !posted.has(hour))
    .reverse();
}

/**
 * GitHub emails the owner when a run fails, so a run fails only at these
 * points: when the newest hour is this many hours behind, and after that
 * once a day. A long outage sends a few emails that way, not dozens.
 */
const EMAIL_AT_HOURS_BEHIND = [4, 12, 24, 48];
/**
 * For something that only a person can fix, one goes out earlier. At one
 * hour it would be too early: while a server is down, every first run of
 * an hour is one hour behind, because the newest hour waits for the next.
 */
const FIRST_EMAIL_TO_A_PERSON = 2;
/** 08:00 UTC. */
const DAILY_HOUR = 8;
/** 08:00 and 20:00 UTC, for when there is no hour yet, or nobody knows how far behind the newest one is. */
const TWICE_DAILY_HOURS = [DAILY_HOUR, 20];

/** The outside clock starts a run in each half of an hour, and the backup clock one more. Only those of the first half may send an email. */
const firstRunOfHour = (now: number) => now % HOUR_SECS < HOUR_SECS / 2;
const isFirstRunAt = (now: number, hoursOfDay: readonly number[]) => firstRunOfHour(now) && hoursOfDay.includes(Math.floor(now / HOUR_SECS) % 24);
const isDailyRun = (now: number) => isFirstRunAt(now, [DAILY_HOUR]);

/**
 * The servers in the order in which a run tries to post through them. In
 * the second half of an hour the second server comes first, so that one
 * that says it is fine and still does not work can never stop every run.
 */
export function serversToPostThrough<T>(now: number, servers: readonly T[]): T[] {
  return firstRunOfHour(now) ? [...servers] : [...servers.slice(1), ...servers.slice(0, 1)];
}

/** What went wrong in a run: nothing, something that may pass by itself, or something only a person can fix. */
export type Trouble = "none" | "temporary" | "person";

/**
 * Whether this run should fail. `behind` is how many hours the newest good
 * hour is behind the newest closed one, or null when there is none or it
 * is not known. `left` is how many hours this run left for the next ones.
 */
export function shouldEmail(now: number, behind: number | null, trouble: Trouble, left: number): boolean {
  // The first hours, and those of a long outage, go in over several runs.
  if (trouble === "none" && left > 0) return false;
  // Without any hour something is wrong even if no step says so. The first good run ends this.
  if (behind === null) return isFirstRunAt(now, TWICE_DAILY_HOURS);
  // New hours do come in, so this is about an older one, or about a server.
  if (behind < FIRST_EMAIL_TO_A_PERSON) return trouble === "person" && isDailyRun(now);
  if (behind > EMAIL_AT_HOURS_BEHIND.at(-1)!) return isDailyRun(now);
  return firstRunOfHour(now) && (EMAIL_AT_HOURS_BEHIND.includes(behind) || (trouble === "person" && behind === FIRST_EMAIL_TO_A_PERSON));
}

/** A low balance is no hurry, so it is reported once a day. */
export function shouldEmailAboutBalance(now: number, balance: bigint, minimum: bigint): boolean {
  return balance < minimum && isDailyRun(now);
}
