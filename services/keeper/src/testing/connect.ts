import type { Server } from "../config.js";
import { publicHttp, type Http } from "../net.js";

/** One question, as it goes over the wire. */
export interface Question {
  url: string;
  /** What an event server is asked. Null for a history server, which is asked by address alone. */
  rpc: { method: string; params: Record<string, unknown> } | null;
  /** The whole question in one text. */
  text: string;
}

/** What comes back. A text body is sent as it is, and anything else as JSON. */
export interface Reply {
  status: number;
  /** The `latest-ledger` header. */
  latestLedger?: number | string | null;
  body: unknown;
}

/** Nobody listens at the address. */
export const NO_ANSWER = "no answer";

export type Servers = (question: Question) => Reply | typeof NO_ANSWER;

/** Changes what one question gets, to play a server that is down or wrong. */
export type Fault = (question: Question, reply: Reply) => Reply | typeof NO_ANSWER;

export const noFault: Fault = (_question, reply) => reply;

/** Changes the JSON of the answers to some questions. */
export const changing =
  (which: (question: Question) => boolean, change: (body: any) => unknown): Fault =>
  (question, reply) =>
    which(question) ? { ...reply, body: change(reply.body) } : reply;

export function withFault(servers: Servers, fault: Fault): Servers {
  return (question) => {
    const reply = servers(question);
    return reply === NO_ANSWER ? reply : fault(question, reply);
  };
}

/** Whether a question is for this server. Two of the real ones share a host, so the whole address counts. */
export const isFor = (server: Server, question: Question) => question.url === server.url || question.url.startsWith(`${server.url}/`);

/**
 * The keeper's own network layer on top of made-up servers, so that a test
 * goes through the same code as a real run, without any waiting.
 *
 * The keeper takes every error for a server that is down. An error thrown
 * by the made-up servers themselves, such as a question they do not know,
 * is a fault in the test, so it is thrown again where the keeper would
 * wait before its next try, and stops the test.
 */
export function connect(servers: Servers): { http: Http; asked: Question[] } {
  const asked: Question[] = [];
  const broken: unknown[] = [];
  const send: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? init.body : null;
    const question: Question = { url, rpc: body === null ? null : JSON.parse(body), text: `${init?.method ?? "GET"} ${url}${body === null ? "" : ` ${body}`}` };
    asked.push(question);
    let reply: ReturnType<Servers>;
    try {
      reply = servers(question);
    } catch (error) {
      broken.push(error);
      throw error;
    }
    if (reply === NO_ANSWER) throw new TypeError("fetch failed");
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    const latest = reply.latestLedger ?? null;
    return new Response(text, { status: reply.status, headers: latest === null ? {} : { "latest-ledger": String(latest) } });
  };
  const pause = async () => {
    if (broken.length > 0) throw broken[0];
  };
  return { http: publicHttp({ fetch: send, pause }), asked };
}
