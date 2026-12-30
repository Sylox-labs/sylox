import type { HourFile } from "@sylox/recompute";
import { combineHour } from "./combine.js";
import type { KeeperConfig, Server, TokenSource } from "./config.js";
import { readEvents, type EventsReading } from "./events.js";
import { WIPED, readHistory, wasWiped, type HistoryReading } from "./history.js";
import { ServerProblem, type Http } from "./net.js";
import { MAX_HOURS_PER_RUN, hoursBehind, hoursToRead, newestReadable } from "./plan.js";
import { disagreedHours, readHour, savedHours, writeHourText } from "./store.js";

export interface MeasureReport {
  /** Hours read and saved in this run, newest first. */
  saved: HourFile[];
  /** Hours that could not be read this time, and why. Each run tries again until the contract no longer takes the hour. */
  missing: { hour: number; why: string }[];
  /** How many of the missing ones got a note, because two servers disagreed about them for the first time. */
  noted: number;
  /** Hours left for the next run, because this run had enough to do. */
  left: number;
  /** How many hours the newest saved hour is behind, or null when nothing was ever saved. */
  behind: number | null;
  /** Things that waiting does not fix. */
  needsPerson: string[];
}

/** Taking an hour from one server alone is meant for a short outage. After this many hours in a row a person should know. */
const HOURS_ALONE = 24;

/** What to say when none of the newest saved hours had a second server of the same kind to check the first one. */
function withoutASecondServer(newest: readonly HourFile[]): string[] {
  if (newest.length < HOURS_ALONE) return [];
  const kinds = [["history", "history"], ["events", "event"]] as const;
  return kinds.flatMap(([kind, name]) => {
    if (newest.some(({ servers }) => servers[kind].length > 1)) return [];
    const answered = [...new Set(newest.flatMap(({ servers }) => servers[kind]))].sort().join(" or ");
    return `For the last ${newest.length} saved hours only one ${name} server answered (${answered}), so nothing checked what it said. If the other one is gone for good, put a new one into services/keeper/src/config.ts.`;
  });
}

/** Asks the first two servers together. The others are spares, asked one by one while fewer than two have answered. */
async function readEventsFromTwo(http: Http, servers: readonly Server[], token: TokenSource, from: number, to: number) {
  const readings: EventsReading[] = [];
  const problems: string[] = [];
  const ask = async (server: Server) => {
    try {
      readings.push(await readEvents(http, server, token, from, to));
    } catch (error) {
      if (!(error instanceof ServerProblem)) throw error;
      problems.push(error.message);
    }
  };
  await Promise.all(servers.slice(0, 2).map(ask));
  for (const spare of servers.slice(2)) if (readings.length < 2) await ask(spare);
  return { readings, problems };
}

/** The stretch of ledgers that covers every hour read, and everything since, which the supply is worked back through. */
function stretchOf(histories: readonly HistoryReading[]): { from: number; to: number } | null {
  // The total of a server that gave no hour is not needed. After a wipe it can be from the old network, whose ledgers went far higher.
  const useful = histories.filter((reading) => reading.hours.size > 0);
  const starts = useful.flatMap((reading) => [...reading.hours.values()].map((hour) => hour.first));
  const totals = useful.flatMap((reading) => (reading.total ? [reading.total.ledger] : []));
  return starts.length > 0 && totals.length > 0 ? { from: Math.min(...starts), to: Math.max(...totals) } : null;
}

/** Reads every hour that is due and not saved yet, and writes each one to `dirs.out`. Posts nothing. */
export async function measureToken(
  http: Http,
  config: Pick<KeeperConfig, "historyServers" | "eventServers">,
  token: TokenSource,
  dirs: { data: string; out: string },
  now: number,
): Promise<MeasureReport> {
  // Hours from before the first one belong to a testnet that was wiped since, and one that is still to come cannot have been read.
  const saved = [...(await savedHours(dirs.data, token.folder))].filter((hour) => hour >= token.firstHour && hour <= newestReadable(now));
  const due = hoursToRead(now, token.firstHour, new Set(saved));
  const hours = due.slice(0, MAX_HOURS_PER_RUN);
  const report: MeasureReport = {
    saved: [],
    missing: [],
    noted: 0,
    left: due.length - hours.length,
    behind: hoursBehind(now, saved),
    needsPerson: [],
  };
  if (hours.length === 0) return report;

  const [newest, ...before] = await Promise.all(saved.sort((a, b) => b - a).slice(0, HOURS_ALONE).map((hour) => readHour(dirs.data, token, hour)));
  if (newest && !newest.ok) report.needsPerson.push(newest.why);
  if (newest?.ok) {
    if (await wasWiped(http, config.historyServers, newest.file)) {
      report.needsPerson.push(WIPED);
      return report;
    }
    report.needsPerson.push(...withoutASecondServer([newest, ...before].flatMap((read) => (read.ok ? [read.file] : []))));
  }

  const histories = await Promise.all(config.historyServers.map((server) => readHistory(http, server, token, hours)));
  const stretch = stretchOf(histories);
  const events = stretch ? await readEventsFromTwo(http, config.eventServers, token, stretch.from, stretch.to) : { readings: [], problems: [] };
  const disagreed = await disagreedHours(dirs.data, token.folder);

  for (const hour of hours) {
    const problems = [...histories.flatMap((reading) => reading.missing.get(hour) ?? []), ...events.problems];
    const combined = combineHour(hour, token, histories, events.readings, problems, { now, disagreed: disagreed.has(hour) });
    if (combined.ok) {
      await writeHourText(dirs.out, token.folder, hour, combined.text);
      report.saved.push(combined.file);
      continue;
    }
    report.missing.push({ hour, why: combined.why });
    if (combined.disagree && !disagreed.has(hour)) {
      await writeHourText(dirs.out, token.folder, hour, `${combined.why}\n`, ".disagreed");
      report.noted++;
    }
  }
  report.behind = hoursBehind(now, [...saved, ...report.saved.map((file) => file.hour)]);
  return report;
}
