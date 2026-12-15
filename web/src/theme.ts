/**
 * The HUSCARL brand ("Ocean & Amber", https://huscarl.studio/branding) as a
 * Mantine theme. The five brand colors, the site ink and white are the whole
 * system: every other value here is a tint, shade or mix of those.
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
  defaultRadius: "md",
  cursorType: "pointer",
  fontFamilyMonospace: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
  headings: { fontWeight: "600" },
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
 * The meaning of a state, and the chip or bar color that shows it. Each
 * background carries its own text color, so a chip reads the same on both
 * themes; only the neutral one follows the theme (see app.css).
 */
export type Tone = "active" | "good" | "neutral" | "warning" | "bad";

export const TONE_COLOR: Record<Tone, string> = {
  active: BRAND.skyBlue,
  good: BRAND.blueGreen,
  neutral: "var(--slaim-neutral-bg)",
  warning: BRAND.amberFlame,
  bad: BRAND.tigerOrange,
};

const TONES: Record<string, Tone> = {
  // tasks and jobs
  running: "active",
  succeeded: "good",
  pending: "neutral",
  held: "neutral",
  lost: "neutral",
  failed: "bad",
  cancelled: "warning",
  // machines
  ready: "good",
  unprobed: "neutral",
  draining: "warning",
  unreachable: "bad",
  error: "bad",
  // requests
  open: "active",
  done: "good",
  declined: "warning",
  // the policy agent
  enabled: "good",
  disabled: "warning",
  // memory mismatches
  over: "bad",
  under: "warning",
};

export const toneOf = (state: string): Tone => TONES[state] ?? "neutral";
