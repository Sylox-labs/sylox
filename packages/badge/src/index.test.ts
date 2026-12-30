import type { RiskScore } from "@sylox/sdk";
import { contrastRatio, WCAG_AA_NORMAL_TEXT } from "@sylox/ui/contrast";
import { describe, expect, expectTypeOf, it } from "vitest";
import { BADGE_TEXT_COLOR, riskBadge, type RiskScoreInput } from "./index.js";

const HOUR_MS = 3_600_000;
const EPOCH = 499_600;
/** The first instant at which a score for `EPOCH` is `hours` hours old. */
const at = (hours: number) => (EPOCH + hours) * HOUR_MS;

type Tag = RiskScoreInput["band"]["tag"];

function score(tag: Tag, overrides: Partial<RiskScoreInput> = {}): RiskScoreInput {
  return { band: { tag }, epoch: BigInt(EPOCH), stale: false, ...overrides };
}

/** What the oracle returns for a tracked asset it has never scored. */
const neverScored = (tag: Tag, stale = true) => score(tag, { epoch: 0n, stale });

it("accepts what al.oracle.score() returns", () => {
  expectTypeOf<RiskScore>().toExtend<RiskScoreInput>();
});

describe("a current score", () => {
  it.each([
    ["Normal", "normal", "#7FB88A"],
    ["Watch", "watch", "#E0B860"],
    ["Warning", "warning", "#E08A4F"],
    ["Distress", "distress", "#FF3B30"],
    ["Event", "event", "#FF3B30"],
  ] as const)("shows the %s band in its own colour", (tag, band, color) => {
    expect(riskBadge(score(tag), at(3))).toEqual({ kind: "band", band, label: tag, color });
  });

  it("accepts an epoch that has been through JSON as a number", () => {
    expect(riskBadge(score("Watch", { epoch: EPOCH }), at(3))).toMatchObject({ band: "watch" });
  });

  it("is still current when the viewer's clock is behind", () => {
    expect(riskBadge(score("Normal"), at(-48))).toMatchObject({ kind: "band", band: "normal" });
  });
});

describe("an unrated asset", () => {
  it("is not rated when the oracle does not track it", () => {
    expect(riskBadge(null, at(3))).toMatchObject({ kind: "unrated", label: "Not rated" });
  });

  it("is not rated, never Normal, before its first score", () => {
    expect(riskBadge(neverScored("Normal"), at(3))).toMatchObject({ kind: "unrated", label: "Not rated" });
  });

  it("is not rated when an event was cleared before its first score, which the oracle reported as not stale before version 3", () => {
    expect(riskBadge(neverScored("Normal", false), at(3))).toMatchObject({ kind: "unrated" });
  });
});

describe("a stale score", () => {
  it.each(["Normal", "Watch", "Warning"] as const)("says so instead of showing %s", (tag) => {
    const badge = riskBadge(score(tag, { stale: true }), at(3));
    expect(badge).toMatchObject({ kind: "stale", label: "Data stale", lastBand: tag.toLowerCase() });
    expect(badge).not.toHaveProperty("band");
  });

  it("is stale past five hours even when the oracle says it is not", () => {
    expect(riskBadge(score("Normal"), at(6) - 1)).toMatchObject({ kind: "band" });
    expect(riskBadge(score("Normal"), at(6))).toMatchObject({ kind: "stale", lastBand: "normal" });
  });
});

describe("a warning from the event registry", () => {
  it("shows a declared event when the score behind it is stale or missing", () => {
    expect(riskBadge(score("Event", { stale: true }), at(500))).toMatchObject({ kind: "band", band: "event" });
    expect(riskBadge(neverScored("Event"), at(3))).toMatchObject({ kind: "band", band: "event" });
  });

  it("shows Distress when the score behind it is stale or missing, because an open event forces it", () => {
    expect(riskBadge(score("Distress", { stale: true }), at(500))).toMatchObject({ kind: "band", band: "distress" });
    expect(riskBadge(neverScored("Distress"), at(3))).toMatchObject({ kind: "band", band: "distress" });
  });
});

it("uses the real clock by default", () => {
  const thisHour = Math.floor(Date.now() / HOUR_MS);
  expect(riskBadge(score("Normal", { epoch: thisHour - 1 }))).toMatchObject({ kind: "band" });
  expect(riskBadge(score("Normal", { epoch: thisHour - 24 }))).toMatchObject({ kind: "stale" });
});

it("keeps badge text readable on every colour, whatever the wallet's theme", () => {
  const inputs = [null, score("Normal", { stale: true }), ...(["Normal", "Watch", "Warning", "Distress", "Event"] as const).map((tag) => score(tag))];
  for (const input of inputs) {
    const { color, label } = riskBadge(input, at(3));
    expect(contrastRatio(BADGE_TEXT_COLOR, color), label).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
  }
});

it("never gives an unrated or stale badge a band's colour", () => {
  const bandColors = (["Normal", "Watch", "Warning", "Distress", "Event"] as const).map((tag) => riskBadge(score(tag), at(3)).color);
  expect(bandColors).not.toContain(riskBadge(null).color);
  expect(bandColors).not.toContain(riskBadge(score("Normal", { stale: true })).color);
});
