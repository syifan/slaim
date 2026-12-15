import { Button } from "@mantine/core";
import { screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { renderApp } from "../test/render.tsx";
import { BRAND, DANGER, TONE_COLOR } from "../theme.ts";
import { Usage } from "./bits.tsx";

const barColor = (label: string) => screen.getByRole("progressbar", { name: label }).style.getPropertyValue("--progress-section-color");

test("a full bar keeps the brand color unless the resource must not run out", () => {
  renderApp(
    <>
      <Usage label="Cores" used={4} total={4} />
      <Usage label="Memory" used={95} total={100} warnWhenFull />
      <Usage label="Spare memory" used={50} total={100} warnWhenFull />
    </>,
  );
  expect(barColor("Cores")).toBe(TONE_COLOR.good);
  expect(barColor("Memory")).toBe(TONE_COLOR.bad);
  expect(barColor("Spare memory")).toBe(TONE_COLOR.good);
});

test("a destructive button is Tiger Orange with Deep Space Blue text", () => {
  renderApp(<Button color={DANGER}>Remove</Button>);
  const style = screen.getByRole("button", { name: "Remove" }).style;
  expect(style.getPropertyValue("--button-bg")).toBe(BRAND.tigerOrange);
  expect(style.getPropertyValue("--button-color")).toBe("var(--mantine-color-black)");
});
