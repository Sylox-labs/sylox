import type { ComponentPropsWithoutRef, CSSProperties } from "react";
import { BADGE_TEXT_COLOR, riskBadge, type RiskScoreInput } from "./index.js";

export interface RiskBadgeProps extends Omit<ComponentPropsWithoutRef<"span">, "children"> {
  /**
   * A score you already fetched, or `null` when the oracle does not track
   * the asset. While it is `undefined` (not loaded yet), no badge shows.
   */
  score: RiskScoreInput | null | undefined;
  /**
   * Current time in milliseconds. When rendering on a server, pass the same
   * value to the first browser render, then stop passing it: a fixed time
   * never goes stale.
   */
  now?: number;
}

const BADGE_STYLE: CSSProperties = {
  display: "inline-block",
  padding: "0 0.6em",
  borderRadius: "1em",
  color: BADGE_TEXT_COLOR,
  fontSize: "0.75em",
  fontWeight: 600,
  lineHeight: 1.75,
  whiteSpace: "nowrap",
};

// Not `position: absolute`: positioned elements are drawn over a wallet's
// sticky header, and can stretch the page when scrolled out of view.
// The zeros stop a wallet's own `span` rules from giving the label a size.
const SCREEN_READER_ONLY: CSSProperties = {
  display: "inline-block",
  width: 1,
  height: 1,
  minWidth: 0,
  minHeight: 0,
  margin: "0 -1px 0 0",
  padding: 0,
  border: 0,
  overflow: "hidden",
  clipPath: "inset(50%)",
};

export function RiskBadge({ score, now, style, ...props }: RiskBadgeProps) {
  if (score === undefined) return null;
  const { label, color } = riskBadge(score, now);
  return (
    <span {...props} style={{ ...BADGE_STYLE, backgroundColor: color, ...style }}>
      <span style={SCREEN_READER_ONLY}>Issuer risk: </span>
      {label}
    </span>
  );
}
