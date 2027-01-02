import localFont from "next/font/local";

// The font files live in ./fonts, so a build never has to download them:
// builds used to fail now and then because Google's font server did not
// answer. They are Google Fonts' own "latin" files, unchanged, each under
// the SIL Open Font License next to it.

// One file holds every weight (a variable font).
export const inter = localFont({
  src: "./fonts/inter-latin.woff2",
  weight: "300 600",
  variable: "--font-inter",
  display: "swap",
});

export const spaceMono = localFont({
  src: [
    { path: "./fonts/space-mono-latin-400.woff2", weight: "400" },
    { path: "./fonts/space-mono-latin-700.woff2", weight: "700" },
  ],
  variable: "--font-space-mono",
  display: "swap",
});

// Display stand-in for the brand's hand-drawn wordmark (brief §4.4). Swap
// for a licensed face later by changing this file and keeping the same
// --font-display-family token. One file holds every weight.
export const bigShoulders = localFont({
  src: "./fonts/big-shoulders-latin.woff2",
  weight: "700 900",
  variable: "--font-display-family",
  display: "swap",
});
