// The risk bands as the Sylox web apps use them: names, labels and
// colors come from @sylox/risk-bands, which wallets also install. The
// score ranges (technical-doc.md §6.3) and CSS tokens live here because
// only these apps need them.

import {
  RISK_BANDS as SHARED_RISK_BANDS,
  type RiskBand as SharedRiskBand,
  type RiskBandName,
} from "@sylox/risk-bands";

export type { RiskBandName };

export interface RiskBand extends SharedRiskBand {
  min: number;
  max: number;
  /** CSS color token (var(...)) used for text/fills representing this band. */
  colorVar: string;
}

const RANGES_AND_TOKENS: Record<
  RiskBandName,
  Pick<RiskBand, "min" | "max" | "colorVar">
> = {
  normal: { min: 0, max: 24, colorVar: "var(--color-risk-normal)" },
  watch: { min: 25, max: 49, colorVar: "var(--color-risk-watch)" },
  warning: { min: 50, max: 74, colorVar: "var(--color-risk-warning)" },
  distress: { min: 75, max: 100, colorVar: "var(--color-risk-crimson)" },
  event: { min: 101, max: 101, colorVar: "var(--color-risk-crimson)" },
};

export const RISK_BANDS: RiskBand[] = SHARED_RISK_BANDS.map((band) => ({
  ...band,
  ...RANGES_AND_TOKENS[band.name],
}));

/**
 * Resolve the band for a numeric score (0-100). "Event" is not reachable by
 * score alone — it is only ever set explicitly when a credit event has been
 * declared, per technical-doc.md §6.3 ("sticky until governance re-registers
 * a new canonical definition version"). Pass `isEventDeclared` to force it.
 */
export function getBandForScore(
  score: number,
  isEventDeclared = false,
): RiskBand {
  if (isEventDeclared) {
    return RISK_BANDS[RISK_BANDS.length - 1];
  }
  const clamped = Math.max(0, Math.min(100, score));
  const band = RISK_BANDS.find(
    (candidate) => clamped >= candidate.min && clamped <= candidate.max,
  );
  if (!band) {
    throw new Error(`No risk band defined for score ${score}`);
  }
  return band;
}
