import { readFileSync } from "node:fs";
import { HOUR_SECS } from "@sylox/recompute";
import { describe, expect, it } from "vitest";
import {
  MAX_HOURS_PER_RUN,
  WINDOW_SECS,
  closesAt,
  hoursBehind,
  hoursForOneRun,
  hoursToPost,
  hoursToRead,
  newestReadable,
  serversToPostThrough,
  shouldEmail,
  shouldEmailAboutBalance,
  type Trouble,
} from "./plan.js";

/** 30 December 2026, from 01:00 to 02:00 UTC. */
const HOUR = 499_609;
const CLOSES_AT = 1_798_596_000;
const THREE_DAYS = 72 * 3_600;

/** From `newest` down to `oldest`, both included. */
const down = (newest: number, oldest: number) => Array.from({ length: newest - oldest + 1 }, (_, i) => newest - i);
const up = (oldest: number, newest: number) => down(newest, oldest).reverse();
/** Every hour a test can come across. */
const ALL = new Set(up(HOUR - 200, HOUR + 200));
const NONE = new Set<number>();

/** `check_epoch_window` in contracts/risk-oracle/src/lib.rs. */
const contractTakes = (hour: number, now: number) => hour < Math.floor(now / 3_600) && now - (hour + 1) * 3_600 <= 72 * 3_600;

describe("the newest hour that can be read", () => {
  it("closes when the next one starts", () => {
    expect(closesAt(HOUR)).toBe(CLOSES_AT);
    expect(new Date(closesAt(HOUR) * 1000).toISOString()).toBe("2026-12-30T02:00:00.000Z");
  });

  it.each([
    [-1, HOUR - 1],
    [0, HOUR - 1],
    [119, HOUR - 1],
    [120, HOUR],
    [121, HOUR],
    [3_600 + 119, HOUR],
    [3_600 + 120, HOUR + 1],
  ])("%i seconds after hour 499609 closed is %i", (seconds, newest) => {
    expect(newestReadable(CLOSES_AT + seconds)).toBe(newest);
  });
});

describe("the hours to read", () => {
  it("are the 72 newest when nothing is saved, newest first", () => {
    expect(hoursToRead(CLOSES_AT + 300, 0, NONE)).toEqual(down(HOUR, HOUR - 71));
  });

  it.each([
    ["119 seconds after it closed: not yet", 119, HOUR - 1],
    ["120 seconds after it closed: its last price has landed", 120, HOUR],
  ])("start with the newest one, %s", (_when, seconds, newest) => {
    expect(hoursToRead(CLOSES_AT + seconds, HOUR - 3, NONE)).toEqual(down(newest, HOUR - 3));
  });

  it.each([
    ["exactly 72 hours after it closed", THREE_DAYS, HOUR],
    ["one second less", THREE_DAYS - 1, HOUR],
    ["one second more", THREE_DAYS + 1, HOUR + 1],
  ])("end with the oldest one the contract still takes, %s", (_when, seconds, oldest) => {
    const hours = hoursToRead(CLOSES_AT + seconds, 0, NONE);
    expect(hours.at(-1)).toBe(oldest);
    expect(hours).toEqual(down(HOUR + 71, oldest));
  });

  it.each([
    ["far back", HOUR - 1_000, down(HOUR, HOUR - 71)],
    ["one before the window", HOUR - 72, down(HOUR, HOUR - 71)],
    ["the oldest in the window", HOUR - 71, down(HOUR, HOUR - 71)],
    ["one later", HOUR - 70, down(HOUR, HOUR - 70)],
    ["the newest hour", HOUR, [HOUR]],
    ["an hour that is still open", HOUR + 1, []],
  ])("start no earlier than the first hour, here %s", (_what, firstHour, hours) => {
    expect(hoursToRead(CLOSES_AT + 300, firstHour, NONE)).toEqual(hours);
  });

  it.each([
    ["everything is saved", ALL, []],
    ["the newest is missing", new Set(up(HOUR - 100, HOUR - 1)), [HOUR]],
    ["there is a gap in the middle", new Set([...ALL].filter((hour) => ![HOUR - 9, HOUR - 8, HOUR - 30].includes(hour))), [HOUR - 8, HOUR - 9, HOUR - 30]],
    ["the oldest is missing", new Set([...ALL].filter((hour) => hour !== HOUR - 71)), [HOUR - 71]],
    ["there is a gap just outside the window", new Set([...ALL].filter((hour) => hour !== HOUR - 72)), []],
    ["only hours are saved that have nothing to do with these", new Set([0, HOUR - 500, HOUR - 72, HOUR + 1, HOUR + 40]), down(HOUR, HOUR - 71)],
  ])("when %s", (_what, saved, hours) => {
    expect(hoursToRead(CLOSES_AT + 300, 0, saved)).toEqual(hours);
  });

  it("leave the saved hours as they were", () => {
    const saved = new Set([HOUR - 1, HOUR]);
    hoursToRead(CLOSES_AT + 300, 0, saved);
    expect([...saved]).toEqual([HOUR - 1, HOUR]);
  });
});

describe("the hours that one run reads", () => {
  const LAST_SECOND_OF_FIRST_HALF = CLOSES_AT + 1_799;
  const SECOND_HALF = CLOSES_AT + 1_800;

  it.each([0, 1, 2, 11, 12])("are all of them when %i are due", (due) => {
    const toRead = down(HOUR, HOUR - due + 1);
    for (const now of [CLOSES_AT + 300, LAST_SECOND_OF_FIRST_HALF, SECOND_HALF, CLOSES_AT + 2_100]) expect(hoursForOneRun(now, toRead)).toEqual(toRead);
  });

  it.each([13, 14, 24, 72])("are the 12 newest of %i in the first half of an hour", (due) => {
    for (const now of [CLOSES_AT, CLOSES_AT + 300, CLOSES_AT + 1_200, LAST_SECOND_OF_FIRST_HALF]) {
      expect(hoursForOneRun(now, down(HOUR, HOUR - due + 1))).toEqual(down(HOUR, HOUR - 11));
    }
  });

  it.each([13, 14, 24, 72])("are the newest and the 11 oldest of %i in the second half, still newest first", (due) => {
    const oldest = HOUR - due + 1;
    for (const now of [SECOND_HALF, CLOSES_AT + 2_100, CLOSES_AT + 3_599]) expect(hoursForOneRun(now, down(HOUR, oldest))).toEqual([HOUR, ...down(oldest + 10, oldest)]);
  });

  it("are chosen by their place in the list, so gaps between them make no difference", () => {
    const toRead = down(HOUR, HOUR - 40).filter((hour) => hour % 2 === 0);
    expect(hoursForOneRun(CLOSES_AT + 300, toRead)).toEqual(toRead.slice(0, 12));
    expect(hoursForOneRun(SECOND_HALF, toRead)).toEqual([toRead[0], ...toRead.slice(-11)]);
  });
});

describe("the hours to post", () => {
  it("are the saved ones that are not posted, oldest first", () => {
    const saved = new Set([HOUR, HOUR - 7, HOUR - 2, HOUR - 5, HOUR - 1]);
    expect(hoursToPost(CLOSES_AT + 300, 0, saved, new Set([HOUR - 5]))).toEqual([HOUR - 7, HOUR - 2, HOUR - 1, HOUR]);
  });

  it.each([
    ["nothing is saved", NONE, NONE, []],
    ["everything is posted", ALL, ALL, []],
    ["nothing is posted", ALL, NONE, up(HOUR - 71, HOUR)],
    ["an older hour was filled in after newer ones were posted", ALL, new Set([...ALL].filter((hour) => hour !== HOUR - 40)), [HOUR - 40]],
    ["something is posted that was never saved", new Set([HOUR]), new Set([HOUR - 1, HOUR + 1]), [HOUR]],
    ["only hours are saved and posted that have nothing to do with these", new Set([5, HOUR - 72, HOUR + 1]), new Set([6, HOUR + 2]), []],
  ])("when %s", (_what, saved, posted, hours) => {
    expect(hoursToPost(CLOSES_AT + 300, 0, saved, posted)).toEqual(hours);
  });

  it("start no earlier than the first hour", () => {
    expect(hoursToPost(CLOSES_AT + 300, HOUR - 2, ALL, NONE)).toEqual([HOUR - 2, HOUR - 1, HOUR]);
    expect(hoursToPost(CLOSES_AT + 300, HOUR + 1, ALL, NONE)).toEqual([]);
  });

  it.each([
    ["two minutes before the contract stops taking one", THREE_DAYS - 120, HOUR],
    ["one second later", THREE_DAYS - 119, HOUR + 1],
    ["in the very last second the contract would take it", THREE_DAYS, HOUR + 1],
  ])("start with the oldest one that can still reach the ledger in time, %s", (_when, seconds, oldest) => {
    expect(hoursToPost(CLOSES_AT + seconds, 0, ALL, NONE)[0]).toBe(oldest);
  });

  it("never hold an hour whose last price can still land", () => {
    expect(hoursToPost(CLOSES_AT + 119, 0, ALL, NONE).at(-1)).toBe(HOUR - 1);
    expect(hoursToPost(CLOSES_AT + 120, 0, ALL, NONE).at(-1)).toBe(HOUR);
  });
});

describe("the contract's own rule", () => {
  /** Every second around the two moments that matter. */
  const seconds = [CLOSES_AT, CLOSES_AT + THREE_DAYS].flatMap((edge) => Array.from({ length: 301 }, (_, i) => edge - 150 + i));

  it("has the window this program counts with", () => {
    const read = (path: string) => readFileSync(new URL(`../../../contracts/${path}`, import.meta.url), "utf8");
    const hours = /^const WINDOW_SECS: u64 = (\d+) \* EPOCH_SECS;$/m.exec(read("risk-oracle/src/lib.rs"))?.[1];
    expect(read("types/src/time.rs")).toMatch(/^pub const EPOCH_SECS: u64 = 3_600;$/m);
    expect(Number(hours) * 3_600).toBe(WINDOW_SECS);
    expect(WINDOW_SECS).toBe(259_200);
  });

  it("is met by every hour to post, now and until two minutes later, and no such hour is left out", () => {
    for (const now of seconds) {
      const expected = [...ALL].filter((hour) => now >= closesAt(hour) + 120 && contractTakes(hour, now) && contractTakes(hour, now + 120));
      expect(hoursToPost(now, 0, ALL, NONE)).toEqual(expected);
    }
  });

  it("is met by every hour to read, and no such hour is left out", () => {
    for (const now of seconds) {
      const expected = [...ALL].filter((hour) => now >= closesAt(hour) + 120 && contractTakes(hour, now));
      expect(hoursToRead(now, 0, NONE)).toEqual(expected.reverse());
    }
  });
});

describe("how many hours the newest one is behind", () => {
  it.each([
    ["the newest that can be read", [HOUR], 0],
    ["an older one", [HOUR - 5], 5],
    ["the newest of several, in any order", [HOUR - 7, HOUR - 2, HOUR - 30], 2],
    ["one from the hour that is still running", [HOUR + 1], -1],
    ["none at all", [], null],
  ])("%s", (_what, hours, behind) => {
    expect(hoursBehind(CLOSES_AT + 120, hours)).toBe(behind);
  });

  it("grows when the next hour can be read, two minutes after it closed", () => {
    expect(hoursBehind(CLOSES_AT + 3_600 + 119, [HOUR])).toBe(0);
    expect(hoursBehind(CLOSES_AT + 3_600 + 120, [HOUR])).toBe(1);
  });
});

describe("the server to post through", () => {
  const order = (minute: number, servers = ["a", "b", "c"]) => serversToPostThrough(CLOSES_AT + minute * 60, servers).join(" ");

  it("is the first one in the first run of an hour, and the second one in the second", () => {
    expect([0, 5, 20, 29].map((minute) => order(minute))).toEqual(Array(4).fill("a b c"));
    expect([30, 35, 59].map((minute) => order(minute))).toEqual(Array(3).fill("b c a"));
  });

  it("is the only one when there is one", () => {
    expect([order(5, ["a"]), order(35, ["a"])]).toEqual(["a", "a"]);
    expect([order(5, []), order(35, [])]).toEqual(["", ""]);
  });

  it("leaves the list in the settings as it is", () => {
    const servers = Object.freeze(["a", "b", "c"]);
    serversToPostThrough(CLOSES_AT + 35 * 60, servers);
    expect(servers).toEqual(["a", "b", "c"]);
  });
});

const at = (time: string) => Date.parse(`${time.replace(" ", "T")}:00Z`) / 1000;
const written = (now: number) => new Date(now * 1000).toISOString().slice(0, 16).replace("T", " ");

/** The moments between two times at which a run starts. */
type Runs = (from: number, to: number) => number[];

/** Runs at these minutes past every hour, found by walking through every minute. */
const past =
  (...minutes: number[]): Runs =>
  (from, to) => {
    const runs: number[] = [];
    for (let now = Math.ceil(from / 60) * 60; now < to; now += 60) if (minutes.includes((now / 60) % 60)) runs.push(now);
    return runs;
  };
const TWICE_AN_HOUR = past(5, 35);

/** The same runs, but this one starts at another time, or not at all. */
const except =
  (runs: Runs, scheduled: string, instead?: string): Runs =>
  (from, to) =>
    runs(from, to).flatMap((now) => (now !== at(scheduled) ? now : instead ? at(instead) : []));

/** Long enough before an outage that at least one run has seen all being well. */
const BEFORE = 8 * HOUR_SECS;

/** When emails go out if nothing can be read, or nothing posted, from `starts` on and for this many hours. All is well before and after. */
function emails(starts: string, hours: number, trouble: Trouble, runs: Runs = TWICE_AN_HOUR): string[] {
  const from = at(starts);
  const to = from + hours * HOUR_SECS;
  let newestGood = newestReadable(from - BEFORE);
  const sent: number[] = [];
  for (const now of runs(from - BEFORE, to + 2 * HOUR_SECS)) {
    const broken = now >= from && now < to;
    if (!broken) newestGood = newestReadable(now);
    const behind = newestReadable(now) - newestGood;
    // With no hour due, a run asks nobody anything and so finds nothing wrong.
    if (shouldEmail(now, behind, broken && behind > 0 ? trouble : "none", 0)) sent.push(now);
  }
  return sent.map(written);
}

describe("the emails of one outage", () => {
  const STARTS = "2026-12-01 10:10";
  const FIRST_TWO_DAYS = ["2026-12-01 14:05", "2026-12-01 22:05", "2026-12-02 10:05", "2026-12-03 10:05"];
  const DAILY = ["2026-12-04 08:05", "2026-12-05 08:05", "2026-12-06 08:05", "2026-12-07 08:05", "2026-12-08 08:05", "2026-12-09 08:05"];

  it.each([
    [3, []],
    [5, FIRST_TWO_DAYS.slice(0, 1)],
    [30, FIRST_TWO_DAYS.slice(0, 3)],
    [60, FIRST_TWO_DAYS],
    [200, [...FIRST_TWO_DAYS, ...DAILY]],
  ])("that may pass by itself, after %i hours", (hours, moments) => {
    expect(emails(STARTS, hours, "temporary")).toEqual(moments);
  });

  it.each([
    [3, []],
    [5, FIRST_TWO_DAYS.slice(0, 1)],
    [30, FIRST_TWO_DAYS.slice(0, 3)],
    [60, FIRST_TWO_DAYS],
    [200, [...FIRST_TWO_DAYS, ...DAILY]],
  ])("that only a person can end, after %i hours: the same and one more at the very start", (hours, moments) => {
    expect(emails(STARTS, hours, "person")).toEqual(["2026-12-01 12:05", ...moments]);
  });

  it("are the same when no server has a problem but the feed stands still, so that nothing can be posted", () => {
    expect(emails(STARTS, 200, "none")).toEqual(emails(STARTS, 200, "temporary"));
  });

  it("are none when all goes well for a week", () => {
    expect(emails(STARTS, 0, "none", (from) => TWICE_AN_HOUR(from, from + 7 * 24 * HOUR_SECS))).toEqual([]);
  });

  // The fewest and the most emails over all 1440 minutes of a day at which the outage can start.
  const minutesOfTheDay = Array.from({ length: 24 * 60 }, (_, i) => written(at("2026-12-01 00:00") + i * 60));
  it.each([
    [3, 0, 0],
    [5, 1, 1],
    [30, 3, 3],
    [60, 4, 5],
    [200, 10, 11],
  ])("are a few and not dozens, whenever it starts: %i hours give %i to %i", (hours, fewest, most) => {
    const counts = minutesOfTheDay.map((starts) => emails(starts, hours, "temporary").length);
    expect([Math.min(...counts), Math.max(...counts)]).toEqual([fewest, most]);
    // One more, two hours after it starts. When the morning run already finds it one hour behind, that run sends one as well.
    const justBeforeTheMorningRun = (i: number) => i > 7 * 60 + 5 && i <= 8 * 60 + 5;
    const withPerson = minutesOfTheDay.map((starts) => emails(starts, hours, "person").length);
    expect(withPerson).toEqual(counts.map((count, i) => count + (justBeforeTheMorningRun(i) ? 2 : 1)));
  });

  it("start within 4 hours, or within 2 when a person is needed, and then never pause for more than a day", () => {
    for (const starts of minutesOfTheDay.filter((_, i) => i % 7 === 0)) {
      for (const [trouble, within] of [["temporary", 4], ["person", 2]] as const) {
        const moments = emails(starts, 200, trouble).map(at);
        expect(moments[0]! - at(starts)).toBeLessThanOrEqual(within * HOUR_SECS);
        expect(Math.max(...moments.slice(1).map((moment, i) => moment - moments[i]!))).toBeLessThanOrEqual(24 * HOUR_SECS);
      }
    }
  });
});

describe("the emails when runs do not start on time", () => {
  /** Later than every run of its hour below, so that they all see the outage begin at the same hour. */
  const STARTS = "2026-12-01 10:50";

  it("come 20 minutes later when every run is 20 minutes late", () => {
    expect(emails(STARTS, 30, "temporary", past(25, 55))).toEqual(["2026-12-01 14:25", "2026-12-01 22:25", "2026-12-02 10:25"]);
  });

  it("come from the other run when every run is 40 minutes late", () => {
    expect(emails(STARTS, 30, "temporary", past(45, 15))).toEqual(["2026-12-01 14:15", "2026-12-01 22:15", "2026-12-02 10:15"]);
  });

  it("lose one when the run that should send it starts at half past or later, or not at all", () => {
    const start = (instead?: string) => emails(STARTS, 30, "temporary", except(TWICE_AN_HOUR, "2026-12-01 14:05", instead));
    expect(start("2026-12-01 14:29")).toEqual(["2026-12-01 14:29", "2026-12-01 22:05", "2026-12-02 10:05"]);
    // The first word of this outage now comes more than 11 hours after it began, and not after 3.
    expect(start("2026-12-01 14:30")).toEqual(["2026-12-01 22:05", "2026-12-02 10:05"]);
    expect(start()).toEqual(["2026-12-01 22:05", "2026-12-02 10:05"]);
  });

  it("lose a whole day when the morning run is skipped after two days", () => {
    const runs = except(TWICE_AN_HOUR, "2026-12-05 08:05");
    expect(emails(STARTS, 120, "temporary", runs).slice(-3)).toEqual(["2026-12-03 10:05", "2026-12-04 08:05", "2026-12-06 08:05"]);
  });

  it("come twice when a run of half past starts only after the full hour", () => {
    const start = (scheduled: string, instead: string) => emails(STARTS, 10, "temporary", except(TWICE_AN_HOUR, scheduled, instead));
    expect(start("2026-12-01 13:35", "2026-12-01 14:02")).toEqual(["2026-12-01 14:02", "2026-12-01 14:05"]);
    expect(start("2026-12-01 14:35", "2026-12-01 15:01")).toEqual(["2026-12-01 14:05", "2026-12-01 15:01"]);
  });

  // GitHub emails whoever started a run. That is the owner of the token at cron-job.org, and nobody for the backup clock.
  it("are asked for a second time by the backup run at 20 past, which reaches nobody", () => {
    expect(emails(STARTS, 30, "temporary", past(5, 20, 35))).toEqual([
      "2026-12-01 14:05", "2026-12-01 14:20", "2026-12-01 22:05", "2026-12-01 22:20", "2026-12-02 10:05", "2026-12-02 10:20",
    ]);
    expect(emails(STARTS, 200, "person", past(5, 20, 35))).toHaveLength(22);
  });

  it("are asked for once each when only the backup run at 20 past is left", () => {
    expect(emails(STARTS, 30, "temporary", past(20))).toEqual(["2026-12-01 14:20", "2026-12-01 22:20", "2026-12-02 10:20"]);
  });
});

describe("whether a run sends an email", () => {
  const TROUBLES: Trouble[] = ["none", "temporary", "person"];
  const MORNING = at("2026-12-30 08:05");
  const NOON = at("2026-12-30 12:05");
  const sending = (now: number, trouble: Trouble, from: number, to: number) => up(from, to).filter((behind) => shouldEmail(now, behind, trouble, 0));

  it.each([
    ["none", [4, 12, 24, 48]],
    ["temporary", [4, 12, 24, 48]],
    ["person", [2, 4, 12, 24, 48]],
  ] as const)("by the hours it is behind, with trouble: %s", (trouble, points) => {
    expect(sending(NOON, trouble, 0, 1_000)).toEqual(points);
    expect(sending(MORNING, trouble, 0, 1_000)).toEqual([...(trouble === "person" ? [0, 1] : []), ...points, ...up(49, 1_000)]);
  });

  it("only in the first half of an hour", () => {
    const minutes = (behind: number, trouble: Trouble) => up(0, 59).filter((minute) => shouldEmail(at("2026-12-30 08:00") + minute * 60, behind, trouble, 0));
    for (const trouble of TROUBLES) {
      expect(minutes(4, trouble)).toEqual(up(0, 29));
      expect(minutes(60, trouble)).toEqual(up(0, 29));
    }
    expect(shouldEmail(at("2026-12-30 08:29") + 59, 4, "none", 0)).toBe(true);
    expect(shouldEmail(at("2026-12-30 08:30"), 4, "none", 0)).toBe(false);
  });

  it("once a day at 08:00 UTC after two days", () => {
    const hours = up(0, 23).filter((hour) => shouldEmail(at("2026-12-30 00:05") + hour * HOUR_SECS, 49, "temporary", 0));
    expect(hours).toEqual([8]);
  });

  // Every run of three days, which is how long a problem with one hour can last.
  const threeDays = TWICE_AN_HOUR(at("2026-12-01 10:00"), at("2026-12-04 10:00"));
  const mornings = ["2026-12-02 08:05", "2026-12-03 08:05", "2026-12-04 08:05"];
  const morningsAndEvenings = ["2026-12-01 20:05", "2026-12-02 08:05", "2026-12-02 20:05", "2026-12-03 08:05", "2026-12-03 20:05", "2026-12-04 08:05"];
  const sent = (behind: number | null, trouble: Trouble) => threeDays.filter((now) => shouldEmail(now, behind, trouble, 0)).map(written);

  it("not while the newest hour is there and nobody is needed", () => {
    expect(sent(0, "none")).toEqual([]);
    expect(sent(0, "temporary")).toEqual([]);
  });

  it("twice a day when nobody knows how far behind it is, or nothing was ever there, even if nothing else is wrong", () => {
    for (const trouble of TROUBLES) expect(sent(null, trouble)).toEqual(morningsAndEvenings);
    // Unless there is more to come in the next runs.
    expect(shouldEmail(MORNING, null, "none", 1)).toBe(false);
  });

  it("once a day when a person is needed for an older hour while new ones come in", () => {
    expect(sent(0, "person")).toEqual(mornings);
  });

  it("once a day, and not every hour, when one server is down as well, so that each new hour only comes with the second run", () => {
    const behind = (now: number) => (now % HOUR_SECS < 1_800 ? 1 : 0);
    expect(threeDays.filter((now) => shouldEmail(now, behind(now), "person", 0)).map(written)).toEqual(mornings);
    expect(threeDays.filter((now) => shouldEmail(now, behind(now), "temporary", 0))).toEqual([]);
  });
});

describe("the low balance reminder", () => {
  const MINIMUM = 5_000_000_000n;
  const week = (runs: Runs, balance: bigint) =>
    runs(at("2026-12-01 09:00"), at("2026-12-08 09:00")).filter((now) => shouldEmailAboutBalance(now, balance, MINIMUM)).map(written);

  it("goes out once a day", () => {
    const mornings = ["02", "03", "04", "05", "06", "07", "08"].map((day) => `2026-12-${day} 08:05`);
    expect(week(TWICE_AN_HOUR, MINIMUM - 1n)).toEqual(mornings);
    expect(week(TWICE_AN_HOUR, 0n)).toEqual(mornings);
  });

  it("does not go out at the minimum or above it", () => {
    expect(week(TWICE_AN_HOUR, MINIMUM)).toEqual([]);
    expect(week(TWICE_AN_HOUR, MINIMUM + 1n)).toEqual([]);
  });

  it("is asked for a second time by the backup run at 20 past, which reaches nobody", () => {
    expect(week(past(5, 20, 35), 0n).slice(0, 2)).toEqual(["2026-12-02 08:05", "2026-12-02 08:20"]);
  });
});

describe("a whole outage, from the first missed hour until all is filled in", () => {
  /** Goes through every run, before, during and after, and gives back the hours that were never posted. */
  function lost(starts: string, hours: number, what: "reading" | "posting", unreadable: ReadonlySet<number> = NONE): number[] {
    const from = at(starts);
    const to = from + hours * HOUR_SECS;
    const firstHour = newestReadable(from - BEFORE);
    const [saved, posted] = [new Set<number>(), new Set<number>()];
    for (const now of TWICE_AN_HOUR(from - BEFORE, to + 12 * HOUR_SECS)) {
      const works = (part: string) => part !== what || now < from || now >= to;
      if (works("reading")) for (const hour of hoursForOneRun(now, hoursToRead(now, firstHour, saved))) if (!unreadable.has(hour)) saved.add(hour);
      if (!works("posting")) continue;
      for (const hour of hoursToPost(now, firstHour, saved, posted).slice(0, MAX_HOURS_PER_RUN)) {
        expect([hour, contractTakes(hour, now), contractTakes(hour, now + 120)]).toEqual([hour, true, true]);
        posted.add(hour);
      }
    }
    return up(firstHour, newestReadable(to)).filter((hour) => !posted.has(hour));
  }
  const hourFrom = (time: string) => at(time) / HOUR_SECS;

  it.each([
    ["reading", 1], ["reading", 24], ["reading", 48], ["reading", 70],
    ["posting", 1], ["posting", 24], ["posting", 48], ["posting", 70],
  ] as const)("costs no hour when there is no %s for %i hours, whatever minute it starts", (what, hours) => {
    for (let minute = 0; minute < 60; minute++) expect(lost(written(at("2026-12-01 10:00") + minute * 60), hours, what)).toEqual([]);
  });

  it("costs only the hours that the contract no longer takes when it is longer", () => {
    // Out for 100 hours, until 5 December at 14:10. At 14:35 the oldest hour the contract still takes is the one that closed on the 2nd at 15:00.
    expect(lost("2026-12-01 10:10", 100, "posting")).toEqual(up(hourFrom("2026-12-01 10:00"), hourFrom("2026-12-02 13:00")));
    expect(lost("2026-12-01 10:10", 100, "reading")).toEqual(up(hourFrom("2026-12-01 10:00"), hourFrom("2026-12-02 13:00")));
  });

  it.each([12, 20])("costs no other hour when %i in a row can never be read, wherever they are", (count) => {
    for (const hours of [24, 48, 70]) {
      const first = hourFrom("2026-12-01 10:00");
      for (let from = first; from + count <= first + hours; from += 3) {
        const unreadable = new Set(up(from, from + count - 1));
        expect(lost("2026-12-01 10:10", hours, "reading", unreadable)).toEqual([...unreadable]);
      }
    }
  });
});

describe("catching up on three days", () => {
  /** What a few runs in a row do, when each one takes only so many hours. */
  function runs(count: number, due: (now: number, done: Set<number>) => number[], take: (now: number, due: number[]) => number[]) {
    const done = new Set<number>();
    return Array.from({ length: count }, (_, i) => {
      const now = CLOSES_AT + 300 + i * 1_800;
      const all = due(now, done);
      const taken = take(now, all);
      for (const hour of taken) done.add(hour);
      const behind = hoursBehind(now, [...done])!;
      return { now, taken: taken.length, behind, email: shouldEmail(now, behind, "none", all.length - taken.length) };
    });
  }
  const reading = () => runs(8, (now, done) => hoursToRead(now, 0, done), hoursForOneRun);
  const posting = () => runs(8, (now, done) => hoursToPost(now, 0, ALL, done), (_now, due) => due.slice(0, MAX_HOURS_PER_RUN));

  it("takes 12 hours in each run", () => {
    expect(MAX_HOURS_PER_RUN).toBe(12);
    // All 72, and the three that closed in the meantime.
    expect(reading().map(({ taken }) => taken)).toEqual([12, 12, 12, 12, 12, 12, 3, 0]);
    expect(posting().map(({ taken }) => taken)).toEqual([12, 12, 12, 12, 12, 12, 3, 0]);
  });

  it("reads the newest hour first and posts it last", () => {
    expect(reading().map(({ behind }) => behind)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(posting().map(({ behind }) => behind)).toEqual([60, 48, 37, 25, 14, 2, 0, 0]);
  });

  it("sends no email while reading catches up", () => {
    expect(reading().filter(({ email }) => email)).toEqual([]);
  });

  it("sends no email while posting catches up and nothing is wrong", () => {
    // The second run ends 48 hours behind, which would be a reason for one at any other time.
    expect(posting().filter(({ email }) => email)).toEqual([]);
  });

  it("sends one while posting catches up and something is wrong", () => {
    for (const trouble of ["temporary", "person"] as const) expect(shouldEmail(CLOSES_AT + 300, 48, trouble, 1)).toBe(true);
  });

  it("sends one again as soon as nothing is left to catch up on and the hours still do not come", () => {
    expect(shouldEmail(CLOSES_AT + 300, 48, "none", 1)).toBe(false);
    expect(shouldEmail(CLOSES_AT + 300, 48, "none", 0)).toBe(true);
  });
});
