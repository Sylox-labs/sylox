// Records what the public testnet servers answer when the keeper reads two neighbouring closed hours.
// src/measure.test.ts plays the answers back. Reads only, needs no key, and asks each server one
// question at a time.
//
//   npm run build && node scripts/record-fixtures.mjs <first hour>
//
// Best take the two hours that closed last: every event since the first of them is kept too, so older
// hours make a larger file. fixtures/README.md says what is kept of each answer.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUR_SECS, formatHour, parseHour } from "@sylox/recompute";
import { loadConfig } from "../dist/config.js";
import { measureToken } from "../dist/measure.js";
import { publicHttp } from "../dist/net.js";
import { hourPath } from "../dist/store.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const first = Number(process.argv[2]);
const second = first + 1;
/** Half an hour after the second hour closed. */
const now = (second + 1) * HOUR_SECS + 1_800;
if (!Number.isSafeInteger(first) || now * 1_000 > Date.now()) throw new Error("Give the number of an hour. It and the one after it must have closed at least half an hour ago.");

/** The servers mostly give the same records, so each one is stored once and an answer lists the places of its records. */
const rows = [];
const places = new Map();
function placeOf(row) {
  const text = JSON.stringify(row);
  if (!places.has(text)) places.set(text, rows.push(row) - 1);
  return places.get(text);
}

const only = (names) => (row) => Object.fromEntries(names.filter((name) => name in row).map((name) => [name, row[name]]));
const hourOf = (ledger) => Math.floor(Date.parse(ledger.closed_at) / 1_000 / HOUR_SECS);
/** Of a page of ledgers: both ends, and the ones around the full hour. */
function nearTheHour(ledgers) {
  const edge = ledgers.findIndex((ledger, i) => i > 0 && hourOf(ledger) !== hourOf(ledgers[i - 1]));
  return ledgers.filter((_, i) => i === 0 || i === ledgers.length - 1 || Math.abs(i - edge) <= 5);
}
const list = (keep) => (body) => ({ _embedded: { records: keep(body._embedded.records).map(placeOf) } });

/** What to keep of each kind of answer. The keeper reads nothing else. */
const KEEP = [
  [/\/ledgers\?/, list((ledgers) => nearTheHour(ledgers).map(only(["sequence", "closed_at", "hash"])))],
  [/\/ledgers\/\d+$/, only(["hash"])],
  [/\/assets\?/, list((assets) => assets.map(only(["balances", "claimable_balances_amount", "liquidity_pools_amount", "contracts_amount"])))],
  [
    /\/liquidity_pools\//,
    list((effects) => effects.map(({ paging_token, liquidity_pool: pool }) => ({ paging_token, ...(pool ? { liquidity_pool: { id: pool.id, reserves: pool.reserves } } : {}) }))),
  ],
  [/\/accounts\//, list((effects) => effects.map(only(["type", "paging_token"])))],
  [/\/$/, only(["network_passphrase", "history_latest_ledger", "history_latest_ledger_closed_at"])],
];
const keepEvents = ({ result: { events, cursor, latestLedger } }) => ({
  result: { events: events.map(only(["id", "ledger", "ledgerClosedAt", "topic", "value"])).map(placeOf), cursor, latestLedger },
});

const answers = {};
const full = (key, value) => (key === "records" || key === "events" ? value.map((place) => rows[place]) : value);

/** Stands in for `fetch`. The keeper gets exactly what is stored, so a field that it needs and that is not kept shows up at once. */
async function recorded(url, init) {
  const question = `${init.method ?? "GET"} ${url}${init.body ? ` ${init.body}` : ""}`;
  if (!answers[question]) {
    const response = await fetch(url, init);
    const text = await response.text();
    const usable = (response.ok || response.status === 404) && !JSON.parse(text).error;
    // The keeper asks again by itself.
    if (!usable) return new Response(text, { status: response.status });
    const keep = init.body ? keepEvents : KEEP.find(([path]) => path.test(url))[1];
    answers[question] = { status: response.status, latestLedger: response.headers.get("latest-ledger"), body: keep(JSON.parse(text)) };
  }
  const { status, latestLedger, body } = answers[question];
  return new Response(JSON.stringify(body, full), { status, headers: latestLedger ? { "latest-ledger": latestLedger } : {} });
}

const config = await loadConfig({});
const token = { ...config.tokens[0], firstHour: first };
const http = publicHttp({ fetch: recorded });
const work = await mkdtemp(join(tmpdir(), "keeper-fixtures-"));

/** One run of the keeper, with some hours saved before it. Returns the texts of the hours it read. */
async function run(name, saved, eventServers = config.eventServers) {
  const dirs = { data: join(work, name, "data"), out: join(work, name, "out") };
  for (const [hour, text] of saved) {
    const path = join(dirs.data, hourPath(token.folder, hour));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  const report = await measureToken(http, { ...config, eventServers }, token, dirs, now);
  console.log(`${name}: read ${report.saved.map((file) => file.hour).join(" and ") || "nothing"}. ${report.missing.map(({ hour, why }) => `${hour}: ${why}`).join(". ")}`);
  return new Map(await Promise.all(report.saved.map(async ({ hour }) => [hour, await readFile(join(dirs.out, hourPath(token.folder, hour)), "utf8")])));
}

try {
  const texts = await run("both hours", []);
  const [older, newer] = [first, second].map((hour) => [hour, texts.get(hour)]);
  if (!older[1] || !newer[1]) throw new Error("The servers did not give both hours. Try again later, or take two other hours.");
  await run("the second hour alone", [older]);
  await run("the first hour alone", [newer]);
  await run("with the spare event server", [], config.eventServers.slice(1));
  // No server has this ledger, as after a wipe.
  const gone = { ...parseHour(older[1]), ledgers: { first: 99_999_998, last: 99_999_999, last_hash: "0".repeat(64) } };
  await run("after a wipe", [[first, formatHour(gone)]]);

  const lines = (items) => items.join(",\n");
  const file = `{
"now": ${now},
"rows": [
${lines(rows.map((row) => JSON.stringify(row)))}
],
"answers": {
${lines(Object.entries(answers).map(([question, answer]) => `${JSON.stringify(question)}: ${JSON.stringify(answer)}`))}
}
}
`;
  await rm(join(FIXTURES, token.folder), { recursive: true, force: true });
  await mkdir(FIXTURES, { recursive: true });
  await writeFile(join(FIXTURES, "answers.json"), file);
  for (const [hour, text] of [older, newer]) {
    const path = join(FIXTURES, hourPath(token.folder, hour));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  console.log(`Saved ${Object.keys(answers).length} answers with ${rows.length} records, ${Math.round(file.length / 1024)} KB.`);
} finally {
  await rm(work, { recursive: true, force: true });
}
