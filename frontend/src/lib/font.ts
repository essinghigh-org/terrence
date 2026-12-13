import dmSans from "../assets/dm-sans-latin.woff2" with { type: "file" };
import fraunces from "../assets/fraunces-display.woff2" with { type: "file" };

// A CSS url() makes Bun inline the font as a data URI. Keep it a cacheable
// same-origin file, including on installations with font-src 'self'.
if (typeof FontFace !== "undefined") {
  document.fonts.add(new FontFace("Fraunces", `url("${fraunces}")`, { weight: "620", display: "swap" }));
  document.fonts.add(new FontFace("DM Sans", `url("${dmSans}")`, { weight: "100 1000", display: "swap" }));
}
