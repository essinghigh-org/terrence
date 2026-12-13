import { isString } from "../lib/type-guards";
type ThemeMode = "light" | "dark";
export type ThemeId = string;

export type ThemeDefinition = Readonly<{
  readonly id: ThemeId;
  readonly label: string;
  readonly mode: ThemeMode;
  readonly colors: Readonly<Record<string, string>>;
}>;

type ThemeInput = Readonly<{
  readonly background: string;
  readonly foreground: string;
  readonly primary: string;
  readonly primaryForeground: string;
  readonly secondary: string;
  readonly secondaryForeground: string;
  readonly muted: string;
  readonly mutedForeground: string;
  readonly accent: string;
  readonly accentForeground: string;
  readonly destructive: string;
  readonly destructiveForeground: string;
  readonly attention?: string;
  readonly border: string;
  readonly input: string;
  readonly info: string;
  readonly success: string;
  readonly successSurface?: string;
  readonly warning: string;
  readonly codeBackground: string;
  readonly codeForeground: string;
  readonly card?: string;
  readonly cardForeground?: string;
  readonly popover?: string;
  readonly popoverForeground?: string;
  readonly ring?: string;
}>;

const color = (name: string): string => `hsl(var(--${name}))`;
const shade = (name: string, amount: number): string =>
  `color-mix(in srgb, ${color(name)} ${amount}%, ${color("code-background")})`;

function createTheme(id: string, label: string, mode: ThemeMode, input: ThemeInput): ThemeDefinition {
  const card = input.card ?? input.background;
  const cardForeground = input.cardForeground ?? input.foreground;
  const popover = input.popover ?? card;
  const popoverForeground = input.popoverForeground ?? cardForeground;

  return {
    id,
    label,
    mode,
    colors: {
      background: input.background,
      foreground: input.foreground,
      topbar: card,
      "topbar-foreground": mode === "light" ? cardForeground : input.codeForeground,
      card,
      "card-foreground": cardForeground,
      popover,
      "popover-foreground": popoverForeground,
      primary: input.primary,
      "primary-foreground": input.primaryForeground,
      secondary: input.secondary,
      "secondary-foreground": input.secondaryForeground,
      muted: input.muted,
      "muted-foreground": input.mutedForeground,
      accent: input.accent,
      "accent-foreground": input.accentForeground,
      destructive: input.destructive,
      "destructive-foreground": input.destructiveForeground,
      attention: input.attention ?? input.destructive,
      border: input.border,
      input: input.input,
      ring: input.ring ?? input.primary,
      // Active runs have an independent status color, even on themes with a blue primary.
      info: input.info,
      "info-foreground": input.info,
      success: input.success,
      "success-surface": input.successSurface ?? `color-mix(in srgb, ${color("success")} 10%, ${color("card")})`,
      warning: input.warning,
      // Contrast pairs for the success and warning tints, derived per theme
      // rather than mixed at call sites. `--success` and `--warning` are
      // icon-weight colours: amber at 50% lightness fails 4.5:1 as body text
      // on a pale tint, which is why three separate hand-written amber
      // banners had grown in the app, each with its own dark-mode override.
      //
      // `-foreground` sits on a solid fill of the colour; `-text` sits on a
      // 10% tint of it over the page background.
      "success-foreground": mode === "light" ? input.background : input.codeBackground,
      "warning-foreground": input.codeBackground,
      "success-text": mode === "light" ? shade("success", 62) : color("success"),
      "warning-text": mode === "light" ? shade("warning", 40) : color("warning"),
      "code-background": input.codeBackground,
      "code-foreground": input.codeForeground,
    },
  };
}

// Retain the original IDs stored in user profiles and browser preferences.
const strataLight = "8.35 71.82% 43.14%";
const strataDark = "10 100% 76.47%";
const black = "0 0% 0%";
const strataDarkColors: ThemeInput = {
  background: "24 13.5% 7.25%",
  foreground: "210 20% 96%",
  card: "22.5 14.29% 10.98%",
  popover: "22 14% 14%",
  primary: strataDark,
  ring: "30 64% 78%",
  primaryForeground: "18.75 33.33% 9.41%",
  secondary: "22 14% 18%",
  secondaryForeground: "30 15% 94%",
  muted: "22 12% 15%",
  mutedForeground: "25 14.46% 67.45%",
  accent: "10 27% 19%",
  accentForeground: strataDark,
  destructive: "339 100% 74%",
  attention: "339 100% 88%",
  destructiveForeground: "18.75 33.33% 9.41%",
  border: "21.18 16.83% 19.8%",
  input: "24 10% 45%",
  info: "207 96% 77%",
  success: "150.7 51.19% 67.06%",
  successSurface: "#274d3d",
  warning: "38 90% 69%",
  codeBackground: "22 12% 5%",
  codeForeground: "30 14% 93%",
};

export const THEMES: readonly ThemeDefinition[] = [
  createTheme("original-light", "Strata", "light", {
    background: "40 20% 97%",
    foreground: "21 15% 15%",
    card: "0 0% 100%",
    primary: strataLight,
    ring: "25 36% 30%",
    primaryForeground: "0 0% 100%",
    secondary: "30 12% 92%",
    secondaryForeground: "20 14% 25%",
    muted: "30 12% 95.5%",
    mutedForeground: "24 8% 38%",
    accent: "14 70% 95%",
    accentForeground: strataLight,
    destructive: "339 81% 39%",
    destructiveForeground: "0 0% 100%",
    border: "30 10% 87%",
    input: "28 8% 53%",
    info: "204 89% 34%",
    success: "158 72% 24%",
    warning: "37 92% 43%",
    codeBackground: "22 13% 12%",
    codeForeground: "32 19% 93%",
  }),
  createTheme("catppuccin-latte", "Catppuccin Latte", "light", {
    background: "220 23% 95%",
    foreground: "234 16% 35%",
    card: "220 22% 98%",
    primary: "220 91% 38%",
    primaryForeground: "220 23% 95%",
    secondary: "220 22% 91%",
    secondaryForeground: "234 16% 35%",
    muted: "220 22% 91%",
    mutedForeground: "233 13% 43%",
    accent: "221 100% 94%",
    accentForeground: "220 91% 44%",
    destructive: "347 87% 38%",
    destructiveForeground: "220 23% 95%",
    border: "220 17% 84%",
    input: "233 13% 56%",
    info: "266 58% 43%",
    success: "109 58% 28%",
    warning: "22 99% 52%",
    codeBackground: "234 16% 20%",
    codeForeground: "220 23% 95%",
  }),
  createTheme("tokyo-day", "Tokyo Day", "light", {
    background: "220 13% 94%",
    foreground: "229 25% 28%",
    card: "0 0% 100%",
    primary: "211 80% 40%",
    primaryForeground: "0 0% 100%",
    secondary: "220 17% 88%",
    secondaryForeground: "229 25% 28%",
    muted: "220 14% 91%",
    mutedForeground: "229 20% 45%",
    accent: "211 80% 93%",
    accentForeground: "211 80% 42%",
    destructive: "349 90% 37%",
    destructiveForeground: "0 0% 100%",
    border: "222 12% 84%",
    input: "222 15% 55%",
    info: "258 44% 42%",
    success: "100 45% 28%",
    warning: "35 80% 48%",
    codeBackground: "229 25% 18%",
    codeForeground: "220 13% 94%",
  }),
  createTheme("nord-light", "Nord Light", "light", {
    background: "220 16% 92%",
    foreground: "220 16% 22%",
    card: "218 27% 96%",
    popover: "0 0% 100%",
    primary: "213 32% 40%",
    primaryForeground: "220 16% 98%",
    secondary: "218 27% 86%",
    secondaryForeground: "220 16% 22%",
    muted: "218 27% 91%",
    mutedForeground: "220 16% 36%",
    accent: "213 32% 90%",
    accentForeground: "213 32% 41%",
    destructive: "354 42% 40%",
    destructiveForeground: "220 16% 98%",
    border: "218 27% 86%",
    input: "220 16% 52%",
    info: "269 29% 38%",
    success: "92 28% 28%",
    warning: "40 63% 49%",
    codeBackground: "220 16% 22%",
    codeForeground: "218 27% 94%",
  }),
  createTheme("rose-pine-dawn", "Rosé Pine Dawn", "light", {
    background: "35 45% 95%",
    foreground: "248 19% 35%",
    card: "35 67% 98%",
    primary: "267 22% 40%",
    primaryForeground: "35 45% 95%",
    secondary: "35 36% 90%",
    secondaryForeground: "248 19% 40%",
    muted: "35 36% 90%",
    mutedForeground: "249 12% 42%",
    accent: "4 53% 67%",
    accentForeground: "248 19% 22%",
    destructive: "343 36% 43%",
    destructiveForeground: "35 67% 98%",
    border: "30 18% 86%",
    input: "249 12% 55%",
    info: "218 43% 36%",
    success: "197 53% 28%",
    warning: "35 77% 50%",
    codeBackground: "248 19% 25%",
    codeForeground: "35 45% 95%",
  }),
  createTheme("solarized-light", "Solarized Light", "light", {
    background: "44 80% 94%",
    foreground: "194 14% 26%",
    card: "45 43% 89%",
    primary: "205 69% 35%",
    primaryForeground: "44 80% 97%",
    secondary: "45 43% 89%",
    secondaryForeground: "192 81% 14%",
    muted: "45 43% 89%",
    mutedForeground: "194 14% 24%",
    accent: "45 100% 35%",
    accentForeground: "192 100% 9%",
    destructive: "1 71% 38%",
    destructiveForeground: "44 80% 97%",
    border: "44 37% 80%",
    input: "194 14% 45%",
    info: "238 39% 40%",
    success: "68 100% 21%",
    warning: "29 83% 52%",
    codeBackground: "192 81% 14%",
    codeForeground: "44 80% 94%",
  }),
  createTheme("everforest-light", "Everforest Light", "light", {
    // Everforest "avante" light: warm paper background, soft green primaries.
    background: "40 23% 97%",
    foreground: "20 14% 27%",
    card: "40 30% 99%",
    popover: "40 30% 99%",
    primary: "96 25% 32%",
    primaryForeground: "40 30% 99%",
    secondary: "41 18% 90%",
    secondaryForeground: "20 14% 27%",
    muted: "41 18% 90%",
    mutedForeground: "25 10% 39%",
    accent: "96 30% 92%",
    accentForeground: "96 25% 30%",
    destructive: "2 65% 42%",
    destructiveForeground: "40 30% 99%",
    border: "39 15% 85%",
    input: "39 13% 52%",
    ring: "96 25% 32%",
    info: "207 35% 34%",
    success: "158 45% 25%",
    warning: "36 72% 49%",
    codeBackground: "20 14% 20%",
    codeForeground: "40 23% 94%",
  }),
  createTheme("flexoki-light", "Flexoki Light", "light", {
    // Flexoki (Stephan Ango): high-contrast warm paper with near-black ink.
    background: "40 29% 97%",
    foreground: "0 6% 11%",
    card: "36 33% 94%",
    popover: "36 33% 94%",
    primary: "190 100% 26%",
    primaryForeground: "40 29% 97%",
    secondary: "38 22% 89%",
    secondaryForeground: "0 6% 11%",
    muted: "38 22% 89%",
    mutedForeground: "0 5% 32%",
    accent: "190 100% 92%",
    accentForeground: "190 100% 22%",
    destructive: "0 72% 40%",
    destructiveForeground: "40 29% 97%",
    border: "38 18% 82%",
    input: "0 5% 45%",
    ring: "190 100% 26%",
    info: "250 34% 39%",
    success: "110 66% 28%",
    warning: "45 100% 34%",
    codeBackground: "0 6% 11%",
    codeForeground: "40 29% 94%",
  }),
  createTheme("original-dark", "Strata", "dark", strataDarkColors),
  createTheme("strata-amoled", "Strata AMOLED", "dark", {
    ...strataDarkColors,
    // Black for large, persistent surfaces. Raised controls keep a warm edge.
    background: black,
    card: black,
    codeBackground: black,
    foreground: "30 10% 93%",
    popover: "24 8% 8%",
    secondary: "24 8% 13%",
    muted: "24 10% 8%",
    mutedForeground: "25 10% 70%",
    accent: "10 34% 13%",
    border: "24 5% 18%",
    input: "24 6% 42%",
    successSurface: "#102b20",
  }),
  createTheme("catppuccin-mocha", "Catppuccin Mocha", "dark", {
    background: "240 21% 15%",
    foreground: "227 68% 88%",
    card: "240 21% 18%",
    popover: "240 21% 23%",
    primary: "217 92% 82%",
    primaryForeground: "240 21% 15%",
    secondary: "240 21% 23%",
    secondaryForeground: "227 68% 88%",
    muted: "240 21% 23%",
    mutedForeground: "231 15% 68%",
    accent: "189 71% 73%",
    accentForeground: "240 21% 15%",
    destructive: "343 81% 75%",
    destructiveForeground: "240 21% 15%",
    border: "240 21% 28%",
    input: "231 15% 56%",
    info: "267 84% 81%",
    success: "115 54% 76%",
    warning: "41 86% 83%",
    codeBackground: "240 23% 10%",
    codeForeground: "227 68% 88%",
  }),
  createTheme("tokyo-night", "Tokyo Night", "dark", {
    background: "235 21% 15%",
    foreground: "229 73% 86%",
    card: "240 13% 10%",
    popover: "228 21% 18%",
    primary: "218 89% 72%",
    primaryForeground: "235 21% 15%",
    secondary: "226 22% 21%",
    secondaryForeground: "229 73% 86%",
    muted: "228 21% 18%",
    mutedForeground: "228 24% 63%",
    accent: "187 72% 52%",
    accentForeground: "235 21% 15%",
    destructive: "349 89% 72%",
    destructiveForeground: "235 21% 15%",
    border: "226 25% 31%",
    input: "226 25% 50%",
    info: "269 82% 81%",
    success: "90 54% 61%",
    warning: "35 67% 64%",
    codeBackground: "240 13% 10%",
    codeForeground: "229 73% 86%",
  }),
  createTheme("dracula", "Dracula", "dark", {
    background: "231 15% 18%",
    foreground: "60 30% 96%",
    card: "232 18% 15%",
    popover: "232 19% 31%",
    primary: "265 89% 78%",
    primaryForeground: "231 15% 18%",
    secondary: "232 19% 31%",
    secondaryForeground: "60 30% 96%",
    muted: "231 17% 25%",
    mutedForeground: "233 15% 73%",
    accent: "191 97% 77%",
    accentForeground: "231 15% 18%",
    destructive: "353 100% 75%",
    destructiveForeground: "231 15% 18%",
    border: "232 19% 36%",
    input: "225 27% 52%",
    info: "191 97% 77%",
    success: "135 94% 65%",
    warning: "31 100% 71%",
    codeBackground: "231 15% 10%",
    codeForeground: "60 30% 96%",
  }),
  createTheme("nord-dark", "Nord Dark", "dark", {
    background: "220 16% 22%",
    foreground: "218 27% 94%",
    card: "220 16% 28%",
    popover: "220 16% 32%",
    primary: "193 43% 67%",
    primaryForeground: "220 16% 22%",
    secondary: "220 16% 32%",
    secondaryForeground: "218 27% 94%",
    muted: "220 16% 28%",
    mutedForeground: "218 27% 89%",
    accent: "213 32% 63%",
    accentForeground: "220 16% 20%",
    destructive: "354 55% 86%",
    destructiveForeground: "220 16% 22%",
    border: "220 16% 36%",
    input: "220 16% 60%",
    info: "263 42% 86%",
    success: "92 28% 73%",
    warning: "40 65% 76%",
    codeBackground: "220 16% 16%",
    codeForeground: "218 27% 94%",
  }),
  createTheme("rose-pine", "Rosé Pine", "dark", {
    background: "249 22% 15%",
    foreground: "245 50% 91%",
    card: "249 22% 18%",
    popover: "248 15% 23%",
    primary: "267 57% 78%",
    primaryForeground: "249 22% 15%",
    secondary: "248 15% 23%",
    secondaryForeground: "245 50% 91%",
    muted: "248 15% 23%",
    mutedForeground: "249 12% 66%",
    accent: "4 59% 83%",
    accentForeground: "249 22% 15%",
    destructive: "343 74% 72%",
    destructiveForeground: "249 22% 15%",
    border: "249 18% 29%",
    input: "249 12% 50%",
    info: "219 80% 80%",
    success: "197 49% 56%",
    warning: "35 88% 73%",
    codeBackground: "249 22% 10%",
    codeForeground: "245 50% 91%",
  }),
  createTheme("gruvbox-dark", "Gruvbox Dark", "dark", {
    background: "0 0% 16%",
    foreground: "43 59% 81%",
    card: "20 7% 22%",
    popover: "21 9% 30%",
    primary: "187 39% 58%",
    primaryForeground: "0 0% 16%",
    secondary: "21 9% 30%",
    secondaryForeground: "43 59% 81%",
    muted: "20 7% 22%",
    mutedForeground: "35 28% 67%",
    accent: "40 66% 49%",
    accentForeground: "0 0% 16%",
    destructive: "356 93% 83%",
    destructiveForeground: "0 0% 16%",
    border: "35 28% 35%",
    input: "35 28% 49%",
    info: "255 48% 83%",
    success: "61 66% 44%",
    warning: "39 80% 62%",
    codeBackground: "0 0% 10%",
    codeForeground: "43 59% 81%",
  }),
  createTheme("solarized-dark", "Solarized Dark", "dark", {
    background: "192 100% 11%",
    foreground: "194 14% 71%",
    card: "192 81% 14%",
    popover: "192 81% 18%",
    primary: "205 69% 58%",
    primaryForeground: "192 100% 11%",
    secondary: "192 81% 18%",
    secondaryForeground: "44 80% 94%",
    muted: "192 81% 14%",
    mutedForeground: "194 14% 80%",
    accent: "45 100% 35%",
    accentForeground: "192 100% 9%",
    destructive: "1 71% 76%",
    destructiveForeground: "192 100% 11%",
    border: "194 14% 35%",
    input: "194 14% 47%",
    info: "238 65% 83%",
    success: "68 100% 36%",
    warning: "18 80% 69%",
    codeBackground: "192 100% 8%",
    codeForeground: "44 80% 94%",
  }),
  createTheme("everforest-dark", "Everforest Dark", "dark", {
    // Everforest "medium": warm dark grey-green, muted forest palette.
    background: "180 9% 12%",
    foreground: "36 26% 84%",
    card: "180 9% 15%",
    popover: "180 10% 18%",
    primary: "77 33% 63%",
    primaryForeground: "180 9% 12%",
    secondary: "180 9% 19%",
    secondaryForeground: "36 26% 84%",
    muted: "180 9% 17%",
    mutedForeground: "35 18% 62%",
    accent: "77 20% 26%",
    accentForeground: "77 40% 72%",
    destructive: "1 51% 72%",
    destructiveForeground: "180 9% 12%",
    border: "180 9% 24%",
    input: "180 8% 45%",
    ring: "77 33% 63%",
    info: "206 39% 75%",
    success: "160 40% 65%",
    warning: "36 53% 59%",
    codeBackground: "180 10% 8%",
    codeForeground: "36 26% 84%",
  }),
  createTheme("kanagawa-wave", "Kanagawa Wave", "dark", {
    // Kanagawa "wave": sumi-e ink blues with soft sakura and autumn accents.
    background: "220 15% 12%",
    foreground: "40 24% 82%",
    card: "219 16% 15%",
    popover: "219 15% 18%",
    primary: "167 46% 62%",
    primaryForeground: "220 15% 12%",
    secondary: "218 14% 20%",
    secondaryForeground: "40 24% 82%",
    muted: "218 15% 18%",
    mutedForeground: "35 16% 62%",
    accent: "168 30% 26%",
    accentForeground: "167 46% 72%",
    destructive: "0 55% 71%",
    destructiveForeground: "220 15% 12%",
    border: "217 14% 26%",
    input: "215 13% 46%",
    ring: "167 46% 62%",
    info: "215 52% 76%",
    success: "88 32% 58%",
    warning: "31 55% 58%",
    codeBackground: "220 17% 8%",
    codeForeground: "40 24% 82%",
  }),
  createTheme("flexoki-dark", "Flexoki Dark", "dark", {
    // Flexoki dark: paper-black base with warm ink tones and vivid accents.
    background: "0 0% 8%",
    foreground: "40 24% 87%",
    card: "0 0% 11%",
    popover: "0 0% 14%",
    primary: "190 100% 42%",
    primaryForeground: "0 0% 8%",
    secondary: "0 0% 17%",
    secondaryForeground: "40 24% 87%",
    muted: "0 0% 14%",
    mutedForeground: "40 12% 64%",
    accent: "190 100% 20%",
    accentForeground: "190 100% 55%",
    destructive: "0 80% 68%",
    destructiveForeground: "0 0% 8%",
    border: "0 0% 24%",
    input: "40 10% 48%",
    ring: "190 100% 42%",
    info: "248 55% 76%",
    success: "110 45% 52%",
    warning: "45 100% 48%",
    codeBackground: "0 0% 5%",
    codeForeground: "40 24% 87%",
  }),
];

export const DEFAULT_THEME_ID = "original-light";
const THEME_STORAGE_KEY = "terrence-theme";
const themesById = new Map(THEMES.map((theme): [string, ThemeDefinition] => [theme.id, theme]));
let themeRevision = 0;
const defaultTheme = ((): ThemeDefinition => {
  const theme = THEMES.find((candidate): boolean => candidate.id === DEFAULT_THEME_ID);
  if (theme === undefined) throw new Error("Default theme is missing");
  return theme;
})();

/*
 * A `legacyPalette()` shadow layer used to live here: 72 aliases re-pointing
 * Tailwind's own palette variables (--color-amber-500, --color-emerald-700,
 * --color-gray-*, --color-sky-400, …) at semantic tokens, so that components
 * still written against raw palette classes would follow the selected theme.
 *
 * Those components are gone. A sweep found 6 of the 72 aliases still
 * referenced — all amber, all part of one hand-written warning-banner recipe
 * that had been copied into three files — and the fix was the missing token
 * the recipe was standing in for (--warning-text) plus a shared Callout, not
 * more aliases. The other 66 were paying a setProperty() call each on every
 * theme switch to define variables nothing read.
 *
 * The one remaining palette class in the app is `bg-black/60` on the dialog
 * scrim, which wants true black rather than a themed near-black.
 */

export function getTheme(themeId: unknown): ThemeDefinition {
  return isString(themeId) ? (themesById.get(themeId) ?? defaultTheme) : defaultTheme;
}

export function getThemeRevision(): number {
  return themeRevision;
}

function getStoredThemeId(): ThemeId {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored !== null) return getTheme(stored).id;
    return DEFAULT_THEME_ID;
  } catch {
    return DEFAULT_THEME_ID;
  }
}

function syncThemeColorMeta(theme: ThemeDefinition): void {
  if (typeof document === "undefined") return;
  // Update every theme-color meta (incl. media-scoped variants) so the
  // browser chrome tracks the selected theme regardless of prefers-color-scheme.
  const content = `hsl(${theme.colors["background"] ?? "0 0% 100%"})`;
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    meta.setAttribute("content", content);
  }
}

export function applyTheme(themeId?: unknown): ThemeId {
  const theme = getTheme(themeId ?? getStoredThemeId());
  themeRevision += 1;
  if (typeof document === "undefined") return theme.id;

  const root = document.documentElement;
  root.dataset["theme"] = theme.id;
  root.classList.toggle("dark", theme.mode === "dark");
  root.style.colorScheme = theme.mode;
  for (const [name, value] of Object.entries(theme.colors)) root.style.setProperty(`--${name}`, value);
  syncThemeColorMeta(theme);

  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme.id);
  } catch {
    // Themes still apply when storage is unavailable.
  }
  return theme.id;
}

export function applyThemeIfUnchanged(themeId: unknown, revision: number): boolean {
  if (revision !== themeRevision) return false;
  applyTheme(themeId);
  return true;
}
