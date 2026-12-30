import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Reply, Servers } from "./connect.js";

/** The folder with the recorded answers. It also holds the two hours that came out of them, laid out as a folder with saved hours. */
export const FIXTURES = fileURLToPath(new URL("../../fixtures/", import.meta.url));

interface Tape {
  now: number;
  rows: unknown[];
  answers: Record<string, Reply>;
}

/**
 * The real servers, as `scripts/record-fixtures.mjs` found them. They only
 * know the questions that were asked back then, word for word.
 */
export async function openTape(): Promise<{ servers: Servers; rows: unknown[]; now: number }> {
  const { now, rows, answers } = JSON.parse(await readFile(`${FIXTURES}answers.json`, "utf8")) as Tape;
  // A recorded list holds the places of its records in `rows`.
  const full = (key: string, value: unknown) => (key === "records" || key === "events" ? (value as number[]).map((place) => rows[place]) : value);
  const servers: Servers = ({ text }) => {
    const reply = answers[text];
    if (!reply) throw new Error(`This question was never recorded: ${text}`);
    // A copy, so that a test can change it.
    return { ...reply, body: JSON.parse(JSON.stringify(reply.body, full)) };
  };
  return { servers, rows, now };
}
