import { setTimeout as sleep } from "node:timers/promises";
import type { Server } from "./config.js";

/** A server gave no answer we can use. Always worth another try later, and never a reason to guess a number. */
export class ServerProblem extends Error {
  constructor(server: Server, problem: string) {
    super(`${server.name} ${problem}`);
    this.name = "ServerProblem";
  }
}

/** It gave no answer after several tries, or was far too slow. Asking it anything else in the same run would only take long. */
export class ServerDown extends ServerProblem {}

export interface Answer {
  /** False when the server says the thing asked for does not exist. */
  found: boolean;
  body: unknown;
  /** The newest ledger the server knew when it answered, if it said. */
  latestLedger: number | null;
}

export interface Http {
  /** Asks a history server for a page. */
  get(server: Server, path: string): Promise<Answer>;
  /** Asks an event server one question. */
  rpc(server: Server, method: string, params: object): Promise<unknown>;
}

/** A silent server must not hold up a whole run. */
const TIMEOUT_MS = 15_000;
/** The pauses between tries. After the last one the server counts as down. */
const PAUSES_MS = [1_000, 4_000];
/** A slow one must not either. After this much time for all of its answers together, the run goes on without it. */
const PATIENCE_MS = 3 * 60_000;

function describe(error: unknown): string {
  if (error instanceof DOMException && error.name === "TimeoutError") return "did not answer in time";
  if (error instanceof SyntaxError) return "gave an answer that is not JSON";
  return "could not be reached";
}

export function publicHttp(options: { fetch?: typeof fetch; pause?: (ms: number) => Promise<unknown> } = {}): Http {
  const { fetch: send = fetch, pause = sleep } = options;
  /** How long each server has taken so far. */
  const taken = new Map<string, number>();
  const takenBy = (server: Server) => taken.get(server.url) ?? 0;

  /** `read` turns an answer into a result, or throws to have the question asked again. */
  async function ask<T>(server: Server, url: string, init: RequestInit, read: (response: Response) => Promise<T>): Promise<T> {
    if (takenBy(server) >= PATIENCE_MS) throw new ServerDown(server, "was too slow, and was not asked any more");
    const started = Date.now();
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await read(await send(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }));
        } catch (error) {
          const ms = PAUSES_MS[attempt];
          if (ms === undefined) throw error instanceof ServerDown ? error : new ServerDown(server, describe(error));
          await pause(ms);
        }
      }
    } finally {
      taken.set(server.url, takenBy(server) + Date.now() - started);
    }
  }

  return {
    get: (server, path) =>
      ask(server, server.url + path, { headers: { accept: "application/json" } }, async (response) => {
        if (!response.ok && response.status !== 404) throw new ServerDown(server, `answered with error ${response.status}`);
        const latest = Number(response.headers.get("latest-ledger") ?? NaN);
        return { found: response.ok, body: await response.json(), latestLedger: Number.isSafeInteger(latest) ? latest : null };
      }),

    rpc: (server, method, params) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
      return ask(server, server.url, { method: "POST", headers: { "content-type": "application/json" }, body }, async (response) => {
        if (!response.ok) throw new ServerDown(server, `answered with error ${response.status}`);
        // An error can arrive inside a normal answer.
        const answer = (await response.json()) as { result?: unknown; error?: { message?: string } } | null;
        if (!answer?.result) throw new ServerDown(server, `refused ${method}: ${answer?.error?.message ?? "no result"}`);
        return answer.result;
      });
    },
  };
}
