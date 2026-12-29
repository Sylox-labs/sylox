import { expect, it } from "vitest";
import { RISK_BANDS } from "./index.js";

it("lists every band once, calmest first", () => {
  expect(RISK_BANDS.map((band) => band.name)).toEqual(["normal", "watch", "warning", "distress", "event"]);
});

it("gives every band a label and a six digit hex colour", () => {
  for (const band of RISK_BANDS) {
    expect(band.label).not.toBe("");
    expect(band.colorHex).toMatch(/^#[0-9A-F]{6}$/);
  }
});
