export type RiskBandName = "normal" | "watch" | "warning" | "distress" | "event";

export interface RiskBand {
  name: RiskBandName;
  label: string;
  colorHex: string;
}

/**
 * Every band, calmest first. Always use the band the oracle returns: it
 * can be more severe than the score alone suggests, for example while a
 * credit event is open.
 */
export declare const RISK_BANDS: readonly RiskBand[];
