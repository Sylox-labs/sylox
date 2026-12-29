import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { RiskBadge } from "./react.js";

const NOW = 499_603 * 3_600_000;
const normal = { band: { tag: "Normal" }, epoch: 499_600n, stale: false } as const;

/** The text a screen reader announces. */
const text = (html: string) => html.replace(/<[^>]+>/g, "");

it("announces what the badge is about, not just the band", () => {
  expect(text(renderToStaticMarkup(<RiskBadge score={normal} now={NOW} />))).toBe("Issuer risk: Normal");
});

it("shows Not rated for an asset the oracle does not track", () => {
  expect(text(renderToStaticMarkup(<RiskBadge score={null} />))).toBe("Issuer risk: Not rated");
});

it("shows Data stale for an old score", () => {
  expect(text(renderToStaticMarkup(<RiskBadge score={{ ...normal, stale: true }} now={NOW} />))).toBe("Issuer risk: Data stale");
});

it("carries its own colours, so it needs no stylesheet", () => {
  const html = renderToStaticMarkup(<RiskBadge score={normal} now={NOW} />);
  expect(html).toContain("background-color:#7FB88A");
  expect(html).toContain("color:#0B0C0E");
});

it("hides its label without CSS positioning, which would draw badges over a wallet's sticky header", () => {
  const html = renderToStaticMarkup(<RiskBadge score={normal} now={NOW} />);
  expect(html).toContain("clip-path:inset(50%)");
  expect(html).not.toContain("position:");
});

it("resets the sizes a wallet's own span rules could give the hidden label", () => {
  const html = renderToStaticMarkup(<RiskBadge score={normal} now={NOW} />);
  expect(html).toContain("width:1px;height:1px;min-width:0;min-height:0;margin:0 -1px 0 0;padding:0;border:0;overflow:hidden");
});

it("shows nothing for a score that has not loaded, instead of breaking the wallet's page", () => {
  expect(renderToStaticMarkup(<RiskBadge score={undefined} />)).toBe("");
});

it("passes span props through and lets style override the defaults", () => {
  const html = renderToStaticMarkup(
    <RiskBadge score={normal} now={NOW} className="mine" id="usdc-risk" style={{ borderRadius: 2 }} />,
  );
  expect(html).toContain('class="mine"');
  expect(html).toContain('id="usdc-risk"');
  expect(html).toContain("border-radius:2px");
  expect(html).toContain("background-color:#7FB88A");
});
