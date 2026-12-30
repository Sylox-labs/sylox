import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { HourFileError, parseHour, startOfHour, type HourFile } from "@sylox/recompute";
import type { TokenSource } from "./config.js";

/**
 * The saved hours: one file each, in a folder per day, such as
 * `usdc/2026-12-30/499608.json`. A file is written once and never changed,
 * because its fingerprint is on the ledger.
 *
 * There can also be a note about an hour, such as `499608.disagreed`: two
 * servers once told different things about it. Without the note, a later
 * run in which one of them is down would take the word of the other.
 */
type Ending = ".json" | ".disagreed";

export function hourPath(folder: string, hour: number, ending: Ending = ".json"): string {
  return join(folder, startOfHour(hour).slice(0, 10), `${hour}${ending}`);
}

async function namesIn(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

const isDay = (name: string) => /^\d{4}-\d{2}-\d{2}$/.test(name);

/** The hour whose file this is, or null for anything that is not exactly in an hour's own place. */
function hourAt(folder: string, day: string, name: string, ending: Ending): number | null {
  const digits = /^\d{1,8}/.exec(name)?.[0];
  return digits !== undefined && hourPath(folder, Number(digits), ending) === join(folder, day, name) ? Number(digits) : null;
}

/** The contract takes nothing older than three days, so the newest days are all that reading and posting need. */
const NEWEST_DAYS = 5;

async function hoursWith(ending: Ending, dir: string, folder: string): Promise<Set<number>> {
  const newestDays = (await namesIn(join(dir, folder))).filter(isDay).sort().slice(-NEWEST_DAYS);
  const hours = await Promise.all(newestDays.map(async (day) => (await namesIn(join(dir, folder, day))).map((name) => hourAt(folder, day, name, ending))));
  return new Set(hours.flat().filter((hour) => hour !== null));
}

/** The saved hours of the newest days. */
export const savedHours = (dir: string, folder: string) => hoursWith(".json", dir, folder);
/** The hours of the newest days with a note, whether or not they were saved later. */
export const disagreedHours = (dir: string, folder: string) => hoursWith(".disagreed", dir, folder);

/** Whether an hour was saved, however long ago. */
export async function isSaved(dir: string, folder: string, hour: number): Promise<boolean> {
  const path = join(dir, hourPath(folder, hour));
  return (await namesIn(dirname(path))).includes(basename(path));
}

/** A saved hour, or why its file cannot be used. */
export type Saved = { ok: true; text: string; file: HourFile } | { ok: false; why: string };

/** Reads a saved hour, and checks that it is still what was saved: this hour, for this token, down to the last byte. */
export async function readHour(dir: string, token: TokenSource, hour: number): Promise<Saved> {
  const text = await readFile(join(dir, hourPath(token.folder, hour)), "utf8");
  const no = (problem: string): Saved => ({ ok: false, why: `The saved file for hour ${hour} was changed: ${problem}` });
  try {
    const file = parseHour(text);
    if (file.hour !== hour || file.asset !== token.asset || file.token !== token.contract) return no("It is about another hour or another token.");
    return { ok: true, text, file };
  } catch (error) {
    if (error instanceof HourFileError) return no(error.message);
    throw error;
  }
}

export async function writeHourText(dir: string, folder: string, hour: number, text: string, ending: Ending = ".json"): Promise<void> {
  const path = join(dir, hourPath(folder, hour, ending));
  await mkdir(dirname(path), { recursive: true });
  // "wx" fails if the file exists, so a saved hour can never be replaced by accident.
  await writeFile(path, text, { flag: "wx" });
}
