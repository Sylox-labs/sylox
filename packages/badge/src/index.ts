import { RISK_BANDS, type RiskBandName } from "@sylox/risk-bands";

const EPOCH_MS = 3_600_000;
/** `score_stale_after_epochs` in Sylox's technical-doc.md, Section 23. */
const MAX_SCORE_AGE_EPOCHS = 5;
const NEUTRAL_COLOR = "#B0B5BC";

/** Text colour that stays readable on every `RiskBadge.color`. */
export const BADGE_TEXT_COLOR = "#0B0C0E";

/** The parts of the oracle's score the badge reads. `al.oracle.score()` returns this shape. */
export interface RiskScoreInput {
  band: { tag: "Normal" | "Watch" | "Warning" | "Distress" | "Event" };
  /** The hour the score was computed for, in hours since 1970. 0 means never scored. */
  epoch: bigint | number;
  stale: boolean;
}

export type RiskBadge = { label: string; color: string } & (
  | { kind: "band"; band: RiskBandName }
  /** `lastBand` is history. Never present it as the current risk. */
  | { kind: "stale"; lastBand: RiskBandName }
  /** Says nothing about safety. Never present it as low risk. */
  | { kind: "unrated" }
);

const UNRATED: RiskBadge = { kind: "unrated", label: "Not rated", color: NEUTRAL_COLOR };

/**
 * What to show for an asset, given a score you already fetched.
 *
 * @param score `null` when the oracle does not track the asset. A failed
 * request is not `null`: you do not know the risk, so show your own error.
 * @param now Current time in milliseconds.
 */
export function riskBadge(score: RiskScoreInput | null, now: number = Date.now()): RiskBadge {
  if (score === null) return UNRATED;

  const band = RISK_BANDS.find(({ name }) => name === score.band.tag.toLowerCase())!;
  const current: RiskBadge = { kind: "band", band: band.name, label: band.label, color: band.colorHex };
  // The oracle forces these two while a credit event is open or
  // declared, whatever the age of the score. An old Distress may instead
  // come from the score alone, but nothing here can tell the two apart.
  if (band.name === "distress" || band.name === "event") return current;

  const epoch = Number(score.epoch);
  if (epoch === 0) return UNRATED;

  // `stale` alone is not enough: it was judged when the score was fetched,
  // and before version 3 of the oracle it could be false for a score that
  // was days old.
  const age = Math.floor(now / EPOCH_MS) - epoch;
  if (score.stale || age > MAX_SCORE_AGE_EPOCHS) {
    return { kind: "stale", lastBand: band.name, label: "Data stale", color: NEUTRAL_COLOR };
  }
  return current;
}
