/**
 * The HUSCARL brand ("Ocean & Amber", https://huscarl.studio/branding) as a
 * Mantine theme. The five brand colors, the site ink and white are the whole
 * system: every other value here is a tint, shade or mix of those. The one
 * exception is the status marks: succeeded is green and failed is red
 * (STATUS), on dots and bars and in failure counts, nowhere else.
 */
import { createTheme, virtualColor, type CSSVariablesResolver, type MantineColorsTuple } from "@mantine/core";

export const BRAND = {
  deepSpaceBlue: "#023047",
  blueGreen: "#219ebc",
  skyBlue: "#8ecae6",
  amberFlame: "#ffb703",
  tigerOrange: "#fb8500",
  ink: "#100e1b",
  white: "#ffffff",
} as const;

/** Sky Blue tints, Sky Blue (3), Blue Green (5), down to Deep Space Blue (9). */
const brand: MantineColorsTuple = ["#eef7fb", "#ddeff8", "#bbdff0", BRAND.skyBlue, "#58b4d1", BRAND.blueGreen, "#177a95", "#0e5c76", "#08465e", BRAND.deepSpaceBlue];
/** White with more and more ink. */
const gray: MantineColorsTuple = ["#f8f8f8", "#f1f1f1", "#e5e4e6", "#d6d6d8", "#bebec1", "#9b9a9f", "#6b6a72", "#53515a", "#3b3944", "#23212d"];
/** Ink with less and less white; 7 is the ink itself, the dark background. */
const dark: MantineColorsTuple = ["#e2e2e4", "#c1c0c4", "#9f9fa4", "#74737b", "#494852", "#36353f", "#23212d", BRAND.ink, "#0c0b14", "#08070e"];

/** The status exception to the palette, with lighter variants that read on the dark theme. */
export const STATUS = {
  ok: "#3f8f5a",
  fail: "#c8443a",
  okOnDark: "#5fb37a",
  failOnDark: "#e06a5f",
} as const;

export const FONT = "'Public Sans', system-ui, -apple-system, 'Segoe UI', sans-serif";

export const theme = createTheme({
  // The ambers are accents with one usable value each, so they are not
  // registered as Mantine colors: use DANGER and the tones below.
  colors: {
    brand,
    gray,
    dark,
    // The primary color is `brand` at a different shade per theme (below).
    // Declaring it as a virtual color makes Mantine choose the text on it
    // per theme too; for a plain color it decides once, from the light shade.
    primary: virtualColor({ name: "primary", light: "brand", dark: "brand" }),
  },
  primaryColor: "primary",
  // Buttons are Deep Space Blue on light and Sky Blue on dark.
  primaryShade: { light: 9, dark: 3 },
  black: BRAND.deepSpaceBlue,
  white: BRAND.white,
  // Text on a filled color is white or Deep Space Blue, whichever reads
  // better; the threshold puts Deep Space Blue on Blue Green and lighter.
  autoContrast: true,
  luminanceThreshold: 0.25,
  defaultRadius: "sm",
  cursorType: "pointer",
  fontFamily: FONT,
  fontFamilyMonospace: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
  // Dense: tables of hundreds of rows are the main thing on most pages.
  fontSizes: { xs: "0.75rem", sm: "0.8125rem", md: "0.875rem", lg: "1rem", xl: "1.125rem" },
  headings: {
    fontFamily: FONT,
    fontWeight: "700",
    sizes: {
      h1: { fontSize: "2.125rem", lineHeight: "1.1", fontWeight: "800" },
      h2: { fontSize: "1.0625rem", lineHeight: "1.3" },
      h3: { fontSize: "0.9375rem", lineHeight: "1.3" },
    },
  },
});

/** Buttons that destroy something, and failure notifications: Tiger Orange, with Deep Space Blue text. */
export const DANGER = BRAND.tigerOrange;

export const cssVariables: CSSVariablesResolver = () => ({
  variables: {},
  light: {
    "--mantine-color-anchor": BRAND.deepSpaceBlue,
    "--mantine-color-error": BRAND.deepSpaceBlue,
    "--slaim-heading": BRAND.deepSpaceBlue,
  },
  dark: {
    "--mantine-color-anchor": BRAND.skyBlue,
    "--mantine-color-error": BRAND.amberFlame,
    "--slaim-heading": BRAND.skyBlue,
  },
});

/**
 * The meaning of a state, and the color of the dot or bar that shows it.
 * The text next to a mark keeps the normal text color; the marks follow the
 * theme through variables (see app.css).
 */
export type Tone = "active" | "good" | "neutral" | "warning" | "bad";

export const TONE_COLOR: Record<Tone, string> = {
  active: "var(--s-run)",
  good: "var(--s-ok)",
  neutral: "var(--s-neutral)",
  warning: "var(--s-warn)",
  bad: "var(--s-fail)",
};

const TONES: Record<string, Tone> = {
  // tasks and jobs
  running: "active",
  succeeded: "good",
  queued: "neutral",
  pending: "neutral",
  held: "neutral",
  idle: "neutral",
  failed: "bad",
  cancelled: "warning",
  // machines
  ready: "good",
  unprobed: "neutral",
  draining: "warning",
  unreachable: "bad",
  error: "bad",
  // sessions
  open: "active",
  done: "good",
  declined: "warning",
  lasting: "active",
  ended: "neutral",
  withdrawn: "neutral",
  awaiting: "warning",
  // the policy agent
  enabled: "good",
  disabled: "warning",
  connected: "good",
  // memory mismatches
  over: "bad",
  under: "warning",
};

export const toneOf = (state: string): Tone => TONES[state] ?? "neutral";
