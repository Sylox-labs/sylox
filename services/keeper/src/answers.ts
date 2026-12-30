import type { Server } from "./config.js";
import { ServerProblem } from "./net.js";

/**
 * Small readers for values inside a server's answer. Each one throws on
 * anything unexpected, so a missing field can never become a zero.
 */

/** Runs `read` on an answer. Whatever goes wrong inside is that server's problem, not a crash. */
export function understand<T>(server: Server, what: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof ServerProblem) throw error;
    throw new ServerProblem(server, `gave an answer about ${what} that could not be read`);
  }
}

/** A ledger number. */
export function ledger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error("not a ledger number");
  return value;
}

/** A written time, as unix seconds. */
export function seconds(value: unknown): number {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  if (Number.isNaN(ms)) throw new Error("not a time");
  return Math.floor(ms / 1000);
}

/** An amount written with a point, such as "12.5000000", in the smallest unit. */
export function units(value: unknown): bigint {
  const parts = typeof value === "string" ? /^(\d+)\.(\d{7})$/.exec(value) : null;
  if (!parts) throw new Error("not an amount");
  return BigInt(parts[1]! + parts[2]!);
}

/** Records and events are numbered by ledger first. This is the ledger part of such a number. */
export function ledgerInCursor(value: unknown): number {
  const start = typeof value === "string" ? /^\d+/.exec(value) : null;
  if (!start) throw new Error("not a cursor");
  return Number(BigInt(start[0]) >> 32n);
}

/** The place in a server's list just before the first record of this ledger. */
export function cursorBefore(ledger: number): string {
  return (BigInt(ledger) << 32n).toString();
}
