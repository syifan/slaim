import { Button } from "@mantine/core";
import { screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { renderApp } from "./test/render.tsx";
import { BRAND, theme } from "./theme.ts";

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

test("state chips keep their text readable", () => {
  expect(contrast(BRAND.deepSpaceBlue, BRAND.skyBlue)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(BRAND.ink, BRAND.blueGreen)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(BRAND.deepSpaceBlue, BRAND.amberFlame)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(BRAND.deepSpaceBlue, BRAND.tigerOrange)).toBeGreaterThanOrEqual(4.5);
});
