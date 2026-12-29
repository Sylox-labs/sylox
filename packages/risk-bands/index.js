// Plain JavaScript on purpose: the web apps import this without a
// build step, and it is published as is.
//
// Colors are a deliberate traffic-light ramp (muted green, amber,
// orange, crimson) rather than an intensity ramp, so Normal reads as
// healthy and Event as a failure without a legend.

/** @type {readonly import("./index.js").RiskBand[]} */
export const RISK_BANDS = [
  { name: "normal", label: "Normal", colorHex: "#7FB88A" },
  { name: "watch", label: "Watch", colorHex: "#E0B860" },
  { name: "warning", label: "Warning", colorHex: "#E08A4F" },
  { name: "distress", label: "Distress", colorHex: "#FF3B30" },
  { name: "event", label: "Event", colorHex: "#FF3B30" },
];
