import { HOUR_SECS, READING_SECS, startOfHour, type HourFile, type Signals } from "@sylox/recompute";
import { describe, expect, it } from "vitest";
import { WIPED } from "./history.js";
import type { MeasureReport } from "./measure.js";
import { publicHttp } from "./net.js";
import type { PostReport } from "./post.js";
import { describeMeasure, describePost } from "./report.js";

/** 30 December 2026, from 01:00 to 02:00 UTC. */
const HOUR = 499_609;
const XLM = 10_000_000n;
const MINIMUM = 500n * XLM;

/** A saved hour with the real pool, supply and issuing of 30 December 2026. Its twelve prices are just above 1.0001234. */
function saved(hour: number, changes: Partial<Pick<HourFile, "flows" | "supply" | "servers">> = {}, prices = (i: number) => 100_012_340_000_000 + i): HourFile {
  return {
    format: "sylox-hour-1",
    network: "testnet",
    asset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    hour,
    starts: startOfHour(hour),
    ledgers: { first: 6_513_748, last: 6_514_467, last_hash: "a9ac10c3eecba9354a36dcb1d1c23343852e9913cfb94cdf9058b424fc90051a" },
    price: {
      feed: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
      symbol: "USDC",
      decimals: 14,
      readings: Array.from({ length: 13 }, (_, i) => ({
        stamp: hour * HOUR_SECS + i * READING_SECS,
        price: String(prices(i)),
        landed: hour * HOUR_SECS + i * READING_SECS + 27,
      })),
    },
    pool: { id: "4cd1f6defba237eecbc5fefe259f89ebc4b5edd49116beb5536c4034fc48d63f", token_reserve: "1447188156595533", xlm_reserve: "1027808662453221" },
    flows: { issued: "2845949717560", redeemed: "60000000", clawed_back: "0", clawbacks: 0, freezes: 0, issuer_flag_changes: 0 },
    supply: "3998517174515761",
    servers: { events: ["a.example", "b.example"], history: ["c.example", "d.example"] },
    ...changes,
  };
}

/** Prices that stop moving after the first eight, so that only eight are good. */
const standsStill = (i: number) => 100_012_340_000_000 + Math.min(i, 8);

const SIGNALS: Signals = {
  peg_ratio: 9_998_636n,
  peg_ratio_p10: 9_998_048n,
  liquidity_2pct: 14_692_642_241_313n,
  redemption_net: -2_845_889_717_560n,
  supply: 3_998_517_174_515_761n,
  supply_change_bps: 7,
  issuer_actions: { auth_revocations: 1, clawback_amount: 2n, clawbacks: 3, flag_changes: 4 },
};

const measured = (changes: Partial<MeasureReport> = {}) =>
  describeMeasure("USDC", { saved: [], missing: [], noted: 0, left: 0, behind: 0, needsPerson: [], ...changes }).join("\n");

const posted = (changes: Partial<PostReport> = {}, balance: bigint | null = MINIMUM) =>
  describePost("USDC", { posting: true, posted: [], withoutNumbers: [], trial: null, behind: 0, left: 0, problem: null, needsPerson: [], ...changes }, balance, MINIMUM).join("\n");

describe("the summary of a reading run", () => {
  it("shows the numbers of the hour it saved", () => {
    expect(measured({ saved: [saved(HOUR)] })).toBe(`## Reading USDC

The newest closed hour is saved.

| Hour from | Price in USD | Sellable USDC | Net redeemed USDC | Supply of USDC |
| --- | --- | --- | --- | --- |
| 2026-12-30 01:00 UTC | 1.000123 | 1,469,264 | -284,588 | 399,851,717 |
`);
  });

  it("is short when there was nothing to do", () => {
    expect(measured()).toBe(`## Reading USDC

The newest closed hour is saved.
`);
  });

  it("says that nothing was ever saved", () => {
    expect(measured({ behind: null })).toBe(`## Reading USDC

No hour has been saved yet.
`);
  });

  it("counts the hours that came from one server of either kind", () => {
    const alone = [
      saved(HOUR, { servers: { events: ["a.example"], history: ["c.example", "d.example"] } }),
      saved(HOUR - 1, { servers: { events: ["a.example", "b.example"], history: ["d.example"] } }),
      saved(HOUR - 2, { servers: { events: ["b.example"], history: ["c.example"] } }),
    ];
    expect(measured({ saved: [...alone, saved(HOUR - 3)] })).toBe(`## Reading USDC

The newest closed hour is saved.

| Hour from | Price in USD | Sellable USDC | Net redeemed USDC | Supply of USDC |
| --- | --- | --- | --- | --- |
| 2026-12-30 01:00 UTC | 1.000123 | 1,469,264 | -284,588 | 399,851,717 |
| 2026-12-30 00:00 UTC | 1.000123 | 1,469,264 | -284,588 | 399,851,717 |
| 2026-12-29 23:00 UTC | 1.000123 | 1,469,264 | -284,588 | 399,851,717 |
| 2026-12-29 22:00 UTC | 1.000123 | 1,469,264 | -284,588 | 399,851,717 |

3 of these came from one server, because the other gave no usable answer.
`);
  });

  it("says why a saved hour has no numbers, in a row of the same table", () => {
    expect(measured({ saved: [saved(HOUR, {}, standsStill), saved(HOUR - 1)] })).toBe(`## Reading USDC

The newest closed hour is saved.

| Hour from | Price in USD | Sellable USDC | Net redeemed USDC | Supply of USDC |
| --- | --- | --- | --- | --- |
| 2026-12-30 01:00 UTC | no numbers: only 8 of 12 price readings are good, and 9 are needed | | | |
| 2026-12-30 00:00 UTC | 1.000123 | 1,469,264 | -284,588 | 399,851,717 |
`);
  });

  it("gives each reason once, with how many hours it holds for and the newest of them", () => {
    const missing = [
      { hour: HOUR, why: "a.example and b.example disagree about the price" },
      { hour: HOUR - 1, why: "c.example could not be reached" },
      { hour: HOUR - 2, why: "c.example could not be reached" },
      { hour: HOUR - 30, why: "c.example could not be reached" },
    ];
    expect(measured({ behind: 5, missing })).toBe(`## Reading USDC

The newest saved hour is 5 hours behind.

Not read this time. The next run tries again:

- 2026-12-30 01:00 UTC: a.example and b.example disagree about the price.
- 3 hours, the newest 2026-12-30 00:00 UTC: c.example could not be reached.
`);
    // The newest hour is found wherever it is in the list.
    expect(measured({ behind: 5, missing: [...missing].reverse() })).toContain("- 3 hours, the newest 2026-12-30 00:00 UTC: c.example could not be reached.");
  });

  it("says how many hours are left for later", () => {
    expect(measured({ saved: [saved(HOUR)], left: 48 })).toMatch(/\n\n48 older hours are left for the next runs\.\n$/);
    expect(measured({ left: 1 })).toMatch(/\n\n1 older hour is left for the next runs\.\n$/);
    expect(measured({ left: 0 })).not.toContain("left");
  });

  it("says in bold when somebody has to look at it", () => {
    expect(measured({ behind: 2, needsPerson: [WIPED, "Something else."] })).toBe(`## Reading USDC

The newest saved hour is 2 hours behind.

**Someone has to look at this:**

- ${WIPED}
- Something else.
`);
  });

  it("keeps all of its parts in one order", () => {
    const text = measured({
      behind: 1,
      saved: [saved(HOUR - 1, { servers: { events: ["a.example"], history: ["c.example"] } })],
      missing: [{ hour: HOUR, why: "c.example could not be reached" }],
      left: 2,
      needsPerson: ["Something."],
    });
    expect(text).toBe(`## Reading USDC

The newest saved hour is 1 hour behind.

| Hour from | Price in USD | Sellable USDC | Net redeemed USDC | Supply of USDC |
| --- | --- | --- | --- | --- |
| 2026-12-30 00:00 UTC | 1.000123 | 1,469,264 | -284,588 | 399,851,717 |

1 of these came from one server, because the other gave no usable answer.

Not read this time. The next run tries again:

- 2026-12-30 01:00 UTC: c.example could not be reached.

2 older hours are left for the next runs.

**Someone has to look at this:**

- Something.
`);
  });
});

describe("the summary of a posting run", () => {
  it("shows what was posted, what it cost, and what is left on the account", () => {
    const text = posted(
      {
        posted: [
          { hour: HOUR - 1, signals: { ...SIGNALS, redemption_net: 12_345n * XLM }, cost: 181_100_000n },
          { hour: HOUR, signals: SIGNALS, cost: 160_000n },
        ],
      },
      24_982_400_000n,
    );
    expect(text).toBe(`## Posting USDC

The newest closed hour is posted.

| Hour from | Price in USD | Sellable USDC | Net redeemed USDC | Supply of USDC |
| --- | --- | --- | --- | --- |
| 2026-12-30 00:00 UTC | 0.999864 | 1,469,264 | 12,345 | 399,851,717 |
| 2026-12-30 01:00 UTC | 0.999864 | 1,469,264 | -284,588 | 399,851,717 |

This cost 18.126 XLM.

The keeper's account holds 2498.24 XLM.
`);
  });

  it("is short when there was nothing to do", () => {
    expect(posted()).toBe(`## Posting USDC

The newest closed hour is posted.

The keeper's account holds 500.00 XLM.
`);
  });

  it("says that nothing was ever posted", () => {
    expect(posted({ behind: null })).toBe(`## Posting USDC

No hour has been posted yet.

The keeper's account holds 500.00 XLM.
`);
  });

  it("says that a trial was one, and nothing about being behind", () => {
    expect(posted({ posting: false, trial: { hour: HOUR, maxFee: 181_100_000n }, behind: 119 }, 24_982_400_000n)).toBe(`## Posting USDC

This was a trial, so nothing was sent. The contract would take the hour of 2026-12-30 01:00 UTC, for at most 18.11 XLM.

The keeper's account holds 2498.24 XLM.
`);
  });

  it("lists the saved hours that have no numbers", () => {
    const why = "only 8 of 12 price readings are good, and 9 are needed";
    const withoutNumbers = [{ hour: HOUR - 2, why }, { hour: HOUR - 1, why }, { hour: HOUR, why: "the supply is zero" }];
    expect(posted({ behind: 3, withoutNumbers })).toBe(`## Posting USDC

The newest posted hour is 3 hours behind.

Saved, but with no numbers to post:

- 2 hours, the newest 2026-12-30 00:00 UTC: only 8 of 12 price readings are good, and 9 are needed.
- 2026-12-30 01:00 UTC: the supply is zero.

The keeper's account holds 500.00 XLM.
`);
  });

  it("says why it stopped early", () => {
    expect(posted({ behind: 6, problem: "this run reached its limit of 100.00 XLM" })).toBe(`## Posting USDC

The newest posted hour is 6 hours behind.

Stopped early: this run reached its limit of 100.00 XLM. The next run tries again.

The keeper's account holds 500.00 XLM.
`);
  });

  it("says in bold when somebody has to look at one thing", () => {
    expect(posted({ behind: 1, needsPerson: ["Hour 499609 was refused: the contract is paused."] })).toBe(`## Posting USDC

The newest posted hour is 1 hour behind.

**Someone has to look at this:**

- Hour 499609 (2026-12-30 01:00 UTC) was refused: the contract is paused.

The keeper's account holds 500.00 XLM.
`);
  });

  it("keeps all of its parts in one order", () => {
    const text = posted(
      {
        behind: 1,
        posted: [{ hour: HOUR - 1, signals: SIGNALS, cost: 3_900_000n }],
        withoutNumbers: [{ hour: HOUR - 2, why: "the supply is zero" }],
        problem: "the server did not answer in time",
        needsPerson: ["Hour 499609 was refused: the contract is paused.", "Something else."],
      },
      MINIMUM - 100_000n,
    );
    expect(text).toBe(`## Posting USDC

The newest posted hour is 1 hour behind.

| Hour from | Price in USD | Sellable USDC | Net redeemed USDC | Supply of USDC |
| --- | --- | --- | --- | --- |
| 2026-12-30 00:00 UTC | 0.999864 | 1,469,264 | -284,588 | 399,851,717 |

This cost 0.39 XLM.

Saved, but with no numbers to post:

- 2026-12-29 23:00 UTC: the supply is zero.

Stopped early: the server did not answer in time. The next run tries again.

**Someone has to look at this:**

- Hour 499609 (2026-12-30 01:00 UTC) was refused: the contract is paused.
- Something else.

The keeper's account holds 499.99 XLM, which is under 500.00. It has to be filled up.
`);
  });

  it.each([
    ["just the minimum", MINIMUM, "The keeper's account holds 500.00 XLM.\n"],
    ["nothing", 0n, "The keeper's account holds 0.00 XLM, which is under 500.00. It has to be filled up.\n"],
    ["plenty", 12_345n * XLM, "The keeper's account holds 12345.00 XLM.\n"],
  ])("speaks of filling up only under the minimum: %s", (_what, balance, line) => {
    expect(posted({}, balance)).toBe(`## Posting USDC\n\nThe newest closed hour is posted.\n\n${line}`);
  });

  it("says how many newer hours are left for later", () => {
    const line = (left: number) => posted({ behind: 48, left }).split("\n\n")[2];
    expect(line(48)).toBe("48 newer hours are left for the next runs.");
    expect(line(1)).toBe("1 newer hour is left for the next runs.");
    expect(posted({ left: 0 })).not.toContain("left");
  });

  it("says that a trial was one, also when there was no hour to try or something went wrong", () => {
    const start = "## Posting USDC\n\nThis was a trial, so nothing was sent.\n\n";
    expect(posted({ posting: false, behind: null })).toBe(`${start}The keeper's account holds 500.00 XLM.\n`);
    expect(posted({ posting: false, behind: 119, problem: "the server did not answer in time" })).toBe(
      `${start}Stopped early: the server did not answer in time. The next run tries again.\n\nThe keeper's account holds 500.00 XLM.\n`,
    );
  });

  it("says so when the balance could not be read", () => {
    expect(posted({}, null)).toMatch(/\n\nThe balance of the keeper's account could not be read this time\.\n$/);
  });
});

it("names the token in the title of each summary", () => {
  const nothing = { missing: [], noted: 0, left: 0, behind: 0, needsPerson: [], withoutNumbers: [], trial: null, problem: null };
  expect(describeMeasure("EURC", { ...nothing, saved: [] })[0]).toBe("## Reading EURC");
  expect(describePost("EURC", { ...nothing, posting: true, posted: [] }, null, MINIMUM)[0]).toBe("## Posting EURC");
});

describe("the numbers in a table", () => {
  const row = (signals: Partial<Signals>) => posted({ posted: [{ hour: HOUR, signals: { ...SIGNALS, ...signals }, cost: 0n }] }).split("\n")[6];

  it.each<[Partial<Signals>, string]>([
    [{ peg_ratio: 10_000_000n }, "1.000000 | 1,469,264 | -284,588 | 399,851,717"],
    [{ peg_ratio: 20_000_000n }, "2.000000 | 1,469,264 | -284,588 | 399,851,717"],
    [{ peg_ratio: 1n }, "0.000000 | 1,469,264 | -284,588 | 399,851,717"],
    [{ peg_ratio: 123_456n }, "0.012346 | 1,469,264 | -284,588 | 399,851,717"],
    [{ liquidity_2pct: 0n, redemption_net: 0n, supply: 9_999_999n }, "0.999864 | 0 | 0 | 0"],
    [{ liquidity_2pct: 10_000_000n, redemption_net: -10_000_000n, supply: 10_000_000n }, "0.999864 | 1 | -1 | 1"],
    [{ redemption_net: -9_999_999n }, "0.999864 | 1,469,264 | 0 | 399,851,717"],
    [{ supply: 123_456_789_012_345_678_901_234_567n }, "0.999864 | 1,469,264 | -284,588 | 12,345,678,901,234,567,890"],
  ])("%o", (signals, cells) => {
    expect(row(signals)).toBe(`| 2026-12-30 01:00 UTC | ${cells} |`);
  });
});

/** The rows of every table in a text, cell by cell. Fails if GitHub would not show one of them as a table. */
function tablesIn(text: string): string[][][] {
  const blocks = text.split("\n\n").filter((block) => block.includes("|"));
  return blocks.map((block) => {
    const rows = block.trimEnd().split("\n").map((line) => {
      expect(line).toMatch(/^\|.*\|$/);
      return line.slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim());
    });
    expect(rows[1]).toEqual(rows[0]!.map(() => "---"));
    expect(rows.filter((cells) => cells.length !== rows[0]!.length)).toEqual([]);
    return rows;
  });
}

describe("what GitHub makes of a summary", () => {
  it("is one table with five cells in every row, whatever is wrong with an hour", () => {
    const files = [
      saved(HOUR),
      saved(HOUR - 1, {}, standsStill),
      saved(HOUR - 2, {}, (i) => 200_100_000_000_000 + i),
      saved(HOUR - 3, { supply: "0" }),
      saved(HOUR - 4, { supply: "2845949717561", flows: { ...saved(HOUR).flows, redeemed: "0" } }),
    ];
    const [table, ...others] = tablesIn(measured({ saved: files }));
    expect(others).toEqual([]);
    expect(table!.slice(2).map((cells) => cells[1])).toEqual([
      "1.000123",
      "no numbers: only 8 of 12 price readings are good, and 9 are needed",
      "no numbers: the price is above 2, which the contract does not accept",
      "no numbers: the supply is zero",
      "no numbers: the supply grew by more than the contract can store",
    ]);
    expect(table!.every((cells) => cells.length === 5)).toBe(true);
  });

  it("does not take a reason with a | in it for a table", () => {
    const why = "a.example refused getEvents: a | b | c";
    expect(measured({ behind: 1, missing: [{ hour: HOUR, why }] })).toContain(`\n- 2026-12-30 01:00 UTC: ${why}.\n`);
  });

  it("keeps a server's own words on one line, even if they hold a line break", async () => {
    // Otherwise the rest of them would leave the list, or turn into a heading or a table.
    const body = JSON.stringify({ error: { message: "try again later\n\n# Not our heading\n\n| a | b |\n| --- | --- |" } });
    const http = publicHttp({ fetch: async () => new Response(body), pause: async () => {} });
    const problem: Error = await http.rpc({ name: "a.example", url: "https://a.example" }, "getEvents", {}).then(() => new Error("it did not refuse"), (error) => error);
    const [before, list] = measured({ behind: 1, missing: [{ hour: HOUR, why: problem.message }] }).split("tries again:\n\n");
    expect({ before: before!.split("\n").length, list: list!.trim().split("\n").length }).toEqual({ before: 5, list: 1 });
  });

  it("keeps a contract's long answer on one line", () => {
    // This is how the Stellar SDK words a trial run that fails without an error code of the contract.
    const problem = `hour ${HOUR}: Transaction simulation failed: "HostError: Error(Budget, ExceededLimit)\n\nEvent log (newest first):\n   0: [Diagnostic Event] ..."`;
    const stopped = posted({ behind: 1, problem }).split("\n").find((line) => line.startsWith("Stopped early"));
    expect(stopped).toMatch(/The next run tries again\.$/);
  });

  it.each([
    [300, `${"x".repeat(300)}.`],
    [301, `${"x".repeat(300)} (cut off here).`],
    [10_000, `${"x".repeat(300)} (cut off here).`],
  ])("cuts a reason off after 300 letters: %i", (length, words) => {
    const why = "x".repeat(length);
    expect(measured({ behind: 1, missing: [{ hour: HOUR, why }] })).toContain(`\n- 2026-12-30 01:00 UTC: ${words}\n`);
    expect(posted({ behind: 1, problem: why })).toContain(`\nStopped early: ${words} The next run tries again.\n`);
    expect(posted({ behind: 1, needsPerson: [why] })).toContain(`\n- ${words}\n`);
  });
});

describe("the words", () => {
  it("do not say that nothing was ever posted when the contract could not be read", () => {
    // Nothing in the contract and not knowing what is in it both have no number of hours behind.
    expect(posted({ behind: null, problem: "the contract could not be read: the server did not answer in time" })).toBe(`## Posting USDC

Stopped early: the contract could not be read: the server did not answer in time. The next run tries again.

The keeper's account holds 500.00 XLM.
`);
  });

  it("end a reason with one full stop", () => {
    // The reason for an hour that cannot be true, such as a supply below zero, brings its own.
    const why = "Not a valid saved hour: supply is not written the expected way.";
    expect(measured({ behind: 1, missing: [{ hour: HOUR, why }] })).not.toContain("..");
  });

  it("are right for a single hour", () => {
    expect(measured({ left: 1 })).not.toContain("1 older hours");
  });

  it("do not call 500.00 less than 500.00", () => {
    expect(posted({}, MINIMUM - 1n)).toContain("holds 499.9999999 XLM, which is under 500.00.");
  });

  it("say when an hour was, wherever a reason names it by its number", () => {
    const stopped = posted({ behind: 1, problem: "hour 499608 could cost up to 80.00 XLM, and the limit is 50.00" });
    expect(stopped).toContain("Stopped early: hour 499608 (2026-12-30 00:00 UTC) could cost up to 80.00 XLM, and the limit is 50.00.");
    const changed = "The saved file for hour 499609 was changed: It is about another hour or another token.";
    expect(measured({ behind: 1, needsPerson: [changed] })).toContain("- The saved file for hour 499609 (2026-12-30 01:00 UTC) was changed: It is");
    // These are other numbers.
    for (const words of ["hour 49960", "hour 4996090", "hours 499609", "ledger 499609"]) expect(posted({ needsPerson: [words] })).toContain(`\n- ${words}.\n`);
  });
});
