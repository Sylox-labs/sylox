import { createServer, type IncomingMessage, type RequestListener, type Server as LocalServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "./config.js";
import { ServerDown, ServerProblem, publicHttp } from "./net.js";

// The pause between two tries, when none is given. Nothing here really waits.
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));

interface Request {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingMessage["headers"];
  body: string;
}

const running: LocalServer[] = [];

/** A real server on this machine, with everything it was asked. */
async function listen(answer: (response: ServerResponse, attempt: number, request: IncomingMessage) => void): Promise<{ server: Server; requests: Request[] }> {
  const requests: Request[] = [];
  const onRequest: RequestListener = async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    requests.push({ method: request.method, path: request.url, headers: request.headers, body });
    answer(response, requests.length, request);
  };
  const local = createServer(onRequest);
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
  running.push(local);
  const { port } = local.address() as AddressInfo;
  return { server: { name: `local:${port}`, url: `http://127.0.0.1:${port}/some/folder` }, requests };
}

function stop(local: LocalServer): Promise<unknown> {
  local.closeAllConnections();
  return new Promise((resolve) => local.close(resolve));
}

const json = (response: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}) =>
  response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));

const HTML = "<!doctype html><title>Just a moment</title>";
const pauses = () => vi.mocked(sleep).mock.calls;

/** The two ways to ask, for what they have in common: the question, a good answer to it, and what the keeper makes of that. */
const WAYS = [
  {
    way: "get",
    ask: (server: Server, http = publicHttp()): Promise<unknown> => http.get(server, "/ledgers/7"),
    good: { sequence: 7 },
    understood: { found: true, body: { sequence: 7 }, latestLedger: null },
  },
  {
    way: "rpc",
    ask: (server: Server, http = publicHttp()): Promise<unknown> => http.rpc(server, "getEvents", {}),
    good: { jsonrpc: "2.0", id: 1, result: { sequence: 7 } },
    understood: { sequence: 7 },
  },
];

/**
 * Takes the place of the clock that each try gets. It runs out when the
 * test says so, with the error of a real one, so nothing has to be timed.
 */
function clocks(): { ms: number; runOut: () => void }[] {
  const started: { ms: number; runOut: () => void }[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    started.push({ ms, runOut: () => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")) });
    return controller.signal;
  });
  return started;
}

/** What the keeper says about a server after its last try. */
async function problemOf(asking: Promise<unknown>): Promise<string> {
  const error = await asking.then(
    () => "it got an answer",
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ServerDown);
  return (error as ServerDown).message;
}

beforeEach(() => vi.mocked(sleep).mockClear());

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(running.splice(0).map(stop));
});

describe("asking a history server", () => {
  it("adds the path to the server's own address and gives back what it said", async () => {
    const { server, requests } = await listen((response) => json(response, { _embedded: { records: [1, 2] } }, 200, { "latest-ledger": "6515121" }));
    const answer = await publicHttp().get(server, "/assets?asset_code=USDC&asset_issuer=GB&cursor=0");
    expect(answer).toEqual({ found: true, body: { _embedded: { records: [1, 2] } }, latestLedger: 6_515_121 });
    expect(requests).toEqual([
      { method: "GET", path: "/some/folder/assets?asset_code=USDC&asset_issuer=GB&cursor=0", headers: expect.objectContaining({ accept: "application/json" }), body: "" },
    ]);
  });

  it.each([
    ["1", 1],
    ["6515121", 6_515_121],
    ["9007199254740991", 9_007_199_254_740_991],
    ["9007199254740992", null],
    ["6515121.5", null],
    ["soon", null],
    ["NaN", null],
  ])("reads the newest ledger from the header %j as %j", async (header, latestLedger) => {
    const { server } = await listen((response) => json(response, {}, 200, { "latest-ledger": header }));
    expect((await publicHttp().get(server, "/")).latestLedger).toBe(latestLedger);
  });

  it("does not make up a newest ledger when the server gave none", async () => {
    const { server } = await listen((response) => json(response, {}));
    expect((await publicHttp().get(server, "/")).latestLedger).toBeNull();
  });

  it("takes a 404 as the answer that there is no such thing, and does not ask again", async () => {
    const { server, requests } = await listen((response) => json(response, { title: "Resource Missing" }, 404));
    expect(await publicHttp().get(server, "/ledgers/99999999")).toEqual({ found: false, body: { title: "Resource Missing" }, latestLedger: null });
    expect(requests).toHaveLength(1);
    expect(pauses()).toEqual([]);
  });

  it("does not take a web page with a 404 for an answer, because then the address itself is wrong", async () => {
    const { server, requests } = await listen((response) => response.writeHead(404, { "content-type": "text/html" }).end(HTML));
    expect(await problemOf(publicHttp().get(server, "/"))).toBe(`${server.name} gave an answer that is not JSON`);
    expect(requests).toHaveLength(3);
  });

  // Real servers say 410 for a ledger from before their history.
  it.each([400, 401, 403, 408, 410, 429, 500, 502, 503, 504])("counts an answer with status %i as a problem", async (status) => {
    const { server, requests } = await listen((response) => json(response, { status }, status));
    expect(await problemOf(publicHttp().get(server, "/"))).toBe(`${server.name} answered with error ${status}`);
    expect(requests).toHaveLength(3);
  });
});

describe("asking an event server", () => {
  it("sends one JSON-RPC question to the server's own address and gives back the result alone", async () => {
    const { server, requests } = await listen((response) => json(response, { jsonrpc: "2.0", id: 1, result: { events: [], cursor: "5" } }));
    const params = { startLedger: 5, pagination: { limit: 1_000 } };
    expect(await publicHttp().rpc(server, "getEvents", params)).toEqual({ events: [], cursor: "5" });
    expect(requests).toEqual([
      { method: "POST", path: "/some/folder", headers: expect.objectContaining({ "content-type": "application/json" }), body: expect.any(String) },
    ]);
    expect(JSON.parse(requests[0]!.body)).toEqual({ jsonrpc: "2.0", id: 1, method: "getEvents", params });
  });

  it.each([400, 404, 410, 429, 500, 502, 503])("counts an answer with status %i as a problem", async (status) => {
    const { server, requests } = await listen((response) => json(response, { result: "still something" }, status));
    expect(await problemOf(publicHttp().rpc(server, "getEvents", {}))).toBe(`${server.name} answered with error ${status}`);
    expect(requests).toHaveLength(3);
  });

  it.each([
    ["an error with a reason", { error: { code: -32_600, message: "startLedger must be within the ledger range: 5 - 9" } }, "startLedger must be within the ledger range: 5 - 9"],
    ["an error without a reason", { error: { code: -32_600 } }, "no result"],
    ["a result of null", { jsonrpc: "2.0", id: 1, result: null }, "no result"],
    ["neither a result nor an error", { jsonrpc: "2.0", id: 1 }, "no result"],
    ["null", null, "no result"],
    ["a list", [], "no result"],
  ])("does not take a normal answer that holds %s for a result", async (_name, body, reason) => {
    const { server, requests } = await listen((response) => json(response, body));
    expect(await problemOf(publicHttp().rpc(server, "getEvents", {}))).toBe(`${server.name} refused getEvents: ${reason}`);
    expect(requests).toHaveLength(3);
  });

  it("names the question that was refused", async () => {
    const { server } = await listen((response) => json(response, { error: { message: "method not found" } }));
    expect(await problemOf(publicHttp().rpc(server, "getHealth", {}))).toBe(`${server.name} refused getHealth: method not found`);
  });
});

describe.each(WAYS)("a server in trouble, asked with $way", ({ ask, good, understood }) => {
  it.each([
    { failures: 0, tries: 1, waited: [] },
    { failures: 1, tries: 2, waited: [[1_000]] },
    { failures: 2, tries: 3, waited: [[1_000], [4_000]] },
  ])("is asked again after $failures failures, with a longer pause each time", async ({ failures, tries, waited }) => {
    const { server, requests } = await listen((response, attempt) => (attempt <= failures ? json(response, {}, 503) : json(response, good)));
    expect(await ask(server)).toEqual(understood);
    expect(requests).toHaveLength(tries);
    expect(pauses()).toEqual(waited);
  });

  it("counts as down after the third failure, and is not asked a fourth time", async () => {
    const { server, requests } = await listen((response, attempt) => (attempt <= 3 ? json(response, {}, 503) : json(response, good)));
    expect(await problemOf(ask(server))).toBe(`${server.name} answered with error 503`);
    expect(requests).toHaveLength(3);
    expect(pauses()).toEqual([[1_000], [4_000]]);
  });

  it("is asked the same question each time", async () => {
    const { server, requests } = await listen((response) => json(response, {}, 500));
    await problemOf(ask(server));
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[2]).toEqual(requests[0]);
  });

  it("is described by its last failure", async () => {
    const { server } = await listen((response, attempt) => {
      if (attempt === 1) return json(response, {}, 500);
      if (attempt === 2) return response.end(HTML);
      return json(response, {}, 429);
    });
    expect(await problemOf(ask(server))).toBe(`${server.name} answered with error 429`);
  });

  it.each([
    ["a web page", HTML],
    ["nothing at all", ""],
    ["half an answer", '{"jsonrpc":"2.0","id":1,"result":{"events":['],
  ])("gives %s in place of JSON", async (_name, text) => {
    const { server, requests } = await listen((response) => response.writeHead(200, { "content-type": "application/json" }).end(text));
    expect(await problemOf(ask(server))).toBe(`${server.name} gave an answer that is not JSON`);
    expect(requests).toHaveLength(3);
  });

  it("refuses the connection", async () => {
    const { server } = await listen((response) => json(response, good));
    await stop(running.pop()!);
    expect(await problemOf(ask(server))).toBe(`${server.name} could not be reached`);
    expect(pauses()).toEqual([[1_000], [4_000]]);
  });

  it("hangs up without a word", async () => {
    const { server, requests } = await listen((_response, _attempt, request) => request.socket.destroy());
    expect(await problemOf(ask(server))).toBe(`${server.name} could not be reached`);
    expect(requests).toHaveLength(3);
  });

  it("hangs up in the middle of its answer", async () => {
    const { server } = await listen((response, _attempt, request) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"result":', () => request.socket.destroy());
    });
    expect(await problemOf(ask(server))).toBe(`${server.name} could not be reached`);
  });

  it("gets 15 seconds for each try and is then given up", async () => {
    const clock = clocks();
    const { server, requests } = await listen((_response, attempt) => clock[attempt - 1]!.runOut());
    expect(await problemOf(ask(server))).toBe(`${server.name} did not answer in time`);
    expect(requests).toHaveLength(3);
    expect(clock.map(({ ms }) => ms)).toEqual([15_000, 15_000, 15_000]);
  });

  it("may not stop in the middle of its answer either", async () => {
    const clock = clocks();
    const { server, requests } = await listen((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"result":');
    });
    const http = publicHttp({
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        // By then the program is reading the answer.
        setImmediate(clock.at(-1)!.runOut);
        return response;
      },
    });
    expect(await problemOf(ask(server, http))).toBe(`${server.name} did not answer in time`);
    expect(requests).toHaveLength(3);
  });

  it("can still answer on the next try", async () => {
    const clock = clocks();
    const { server, requests } = await listen((response, attempt) => (attempt === 1 ? clock[0]!.runOut() : json(response, good)));
    expect(await ask(server)).toEqual(understood);
    expect(requests).toHaveLength(2);
    expect(clock).toHaveLength(2);
  });

  it("is described the same way when a real clock runs out", async () => {
    const realClock = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realClock(1));
    const { server } = await listen(() => {});
    expect(await problemOf(ask(server))).toBe(`${server.name} did not answer in time`);
  });
});

describe("a slow server", () => {
  const SLOW: Server = { name: "slow", url: "https://slow.example" };
  const QUICK: Server = { name: "quick", url: "https://quick.example" };
  const TOO_SLOW = "slow was too slow, and was not asked any more";

  /** The slow server takes this many seconds for each answer, by the clock that the program looks at. */
  function world(seconds: number, status = 200) {
    vi.useFakeTimers({ toFake: ["Date"] });
    const asked: string[] = [];
    const wait = async (ms: number) => void vi.setSystemTime(Date.now() + ms);
    const http = publicHttp({
      fetch: async (url) => {
        asked.push(new URL(String(url)).host);
        if (!String(url).startsWith(SLOW.url)) return Response.json({});
        await wait(seconds * 1000);
        return Response.json({}, { status });
      },
      pause: wait,
    });
    return { asked, http, askSlow: () => http.get(SLOW, "/") };
  }

  afterEach(() => vi.useRealTimers());

  it("is asked for three minutes in all, and then counts as down for the rest of the run", async () => {
    const { asked, askSlow } = world(12);
    for (let i = 0; i < 15; i++) await askSlow();
    expect(asked).toHaveLength(15);
    expect(await problemOf(askSlow())).toBe(TOO_SLOW);
    expect(await problemOf(askSlow())).toBe(TOO_SLOW);
    expect(asked).toHaveLength(15);
  });

  it("may still give the answer that uses up the time", async () => {
    const { askSlow } = world(179);
    await askSlow();
    expect(await askSlow()).toMatchObject({ found: true });
    expect(await problemOf(askSlow())).toBe(TOO_SLOW);
  });

  it("takes no time away from the others", async () => {
    const { http, askSlow } = world(180);
    await askSlow();
    expect(await problemOf(askSlow())).toBe(TOO_SLOW);
    for (let i = 0; i < 100; i++) await http.get(QUICK, "/");
  });

  it("is not blamed for the time that passes between its answers", async () => {
    const { askSlow } = world(1);
    for (let i = 0; i < 10; i++) {
      await askSlow();
      vi.setSystemTime(Date.now() + 60_000);
    }
  });

  it("uses up its time with answers that are no use as well, and with the pauses between them", async () => {
    // Three tries of 10 seconds and pauses of 1 and 4 seconds make 35 seconds a question.
    const { asked, askSlow } = world(10, 503);
    for (let i = 0; i < 6; i++) expect(await problemOf(askSlow())).toBe("slow answered with error 503");
    expect(await problemOf(askSlow())).toBe(TOO_SLOW);
    expect(asked).toHaveLength(18);
  });

  it("starts with a clean slate in the next run", async () => {
    await world(180).askSlow();
    await world(180).askSlow();
  });
});

describe("the network layer", () => {
  it("keeps the answers of questions asked at the same time apart", async () => {
    const waiting: (() => void)[] = [];
    // The first question is answered last.
    const { server } = await listen((response, attempt, request) => {
      waiting.push(() => json(response, { asked: request.url }));
      if (attempt === 2) for (const answer of waiting.reverse()) answer();
    });
    const http = publicHttp();
    const [one, two] = await Promise.all([http.get(server, "/one"), http.get(server, "/two")]);
    expect([one.body, two.body]).toEqual([{ asked: "/some/folder/one" }, { asked: "/some/folder/two" }]);
  });

  it("uses the pause and the fetch it is given", async () => {
    const waited: number[] = [];
    const asked: string[] = [];
    const http = publicHttp({
      fetch: async (url) => {
        asked.push(String(url));
        return new Response("{}", { status: 500 });
      },
      pause: async (ms) => waited.push(ms),
    });
    expect(await problemOf(http.get({ name: "nowhere", url: "https://nowhere.example" }, "/x"))).toBe("nowhere answered with error 500");
    expect(asked).toEqual(["https://nowhere.example/x", "https://nowhere.example/x", "https://nowhere.example/x"]);
    expect(waited).toEqual([1_000, 4_000]);
    expect(pauses()).toEqual([]);
  });

  it("describes a problem with the server's name first", () => {
    const problem = new ServerProblem({ name: "horizon.example", url: "https://horizon.example" }, "is asleep");
    expect(problem).toBeInstanceOf(Error);
    expect(problem.name).toBe("ServerProblem");
    expect(problem.message).toBe("horizon.example is asleep");
  });
});
