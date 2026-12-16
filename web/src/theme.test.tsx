import { Button } from "@mantine/core";
import { screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { renderApp } from "./test/render.tsx";
import appCss from "./app.css?raw";
import { StateChip } from "./components/bits.tsx";
import { BRAND, theme, TONE_COLOR, toneOf, type Tone } from "./theme.ts";

/** WCAG contrast ratio of two #rrggbb colors. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** The variables Mantine generates for one color scheme. */
function generated(scheme: "light" | "dark"): Record<string, string> {
  const css = [...document.querySelectorAll("style")].map((style) => style.textContent ?? "").join("\n");
  const block = css.split(`:root[data-mantine-color-scheme="${scheme}"]`)[1]!.split("}")[0]!;
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

test("a primary button reads on both themes, also when hovered", () => {
  renderApp(<Button>Save</Button>);
  // The button's text color is a variable that Mantine sets per scheme.
  expect(screen.getByRole("button", { name: "Save" }).style.getPropertyValue("--button-color")).toBe("var(--mantine-color-primary-contrast)");

  const brand = theme.colors!.brand!;
  const hex = (value: string): string => {
    if (value === "var(--mantine-color-white)") return theme.white!;
    if (value === "var(--mantine-color-black)") return theme.black!;
    const shade = /^var\(--mantine-color-primary-(\d)\)$/.exec(value);
    if (!shade) throw new Error(`unexpected color ${value}`);
    return brand[Number(shade[1])]!;
  };
  const seen: Record<string, string> = {};
  for (const scheme of ["light", "dark"] as const) {
    const vars = generated(scheme);
    const text = hex(vars["--mantine-color-primary-contrast"]!);
    seen[scheme] = `${text} on ${hex(vars["--mantine-color-primary-filled"]!)}`;
    for (const background of ["--mantine-color-primary-filled", "--mantine-color-primary-filled-hover"]) {
      expect(contrast(text, hex(vars[background]!)), `${scheme}: ${text} on ${vars[background]}`).toBeGreaterThanOrEqual(4.5);
    }
  }
  expect(seen).toEqual({ light: `${BRAND.white} on ${BRAND.deepSpaceBlue}`, dark: `${BRAND.deepSpaceBlue} on ${BRAND.skyBlue}` });
});

/** The declarations of the rule in app.css with exactly this selector. */
function rule(selector: string): Record<string, string> {
  const at = appCss.indexOf(`\n${selector} {`);
  if (at < 0) throw new Error(`app.css has no rule ${selector}`);
  const body = appCss.slice(appCss.indexOf("{", at) + 1, appCss.indexOf("}", at));
  return Object.fromEntries([...body.matchAll(/([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

test("every state chip is styled, with text that reads on its background, on both themes", () => {
  // What the stylesheet assigns: each tone's background, and its text color or the chips' common one.
  const neutral = { light: rule(":root"), dark: rule(':root[data-mantine-color-scheme="dark"]') };
  const tones: Tone[] = ["active", "good", "neutral", "warning", "bad"];
  for (const tone of tones) {
    for (const scheme of ["light", "dark"] as const) {
      const styles = { ...rule(".chip"), ...rule(`.chip[data-tone="${tone}"]`) };
      const value = (v: string) => /^var\((--[\w-]+)\)$/.exec(v)?.[1];
      const resolve = (v: string) => (value(v) ? neutral[scheme][value(v)!]! : v);
      const [text, background] = [resolve(styles.color!), resolve(styles.background!)];
      expect(contrast(text, background), `${tone}, ${scheme}: ${text} on ${background}`).toBeGreaterThanOrEqual(4.5);
      // Bars and message edges use the same color for the tone as the chip does.
      expect(styles.background).toBe(TONE_COLOR[tone]);
    }
  }

  // And each state gets its tone's chip.
  const states = ["running", "succeeded", "pending", "held", "lost", "failed", "cancelled", "ready", "unprobed", "draining", "unreachable", "error", "open", "done", "declined", "enabled", "disabled", "over", "under"];
  renderApp(<>{states.map((state) => <StateChip key={state} state={state} />)}</>);
  for (const state of states) {
    const chip = screen.getByText(state).closest(".chip") as HTMLElement;
    expect(chip.dataset.tone, state).toBe(toneOf(state));
  }
  expect(new Set(states.map(toneOf))).toEqual(new Set(tones));
});
