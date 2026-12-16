import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { COLOR_SCHEME_KEY } from "../Providers.tsx";
import { renderApp } from "../test/render.tsx";
import { matchingMedia } from "../test/setup.ts";
import { ColorSchemeMenu } from "./brand.tsx";

const scheme = () => document.documentElement.getAttribute("data-mantine-color-scheme");

async function choose(name: RegExp) {
  await userEvent.click(screen.getByRole("button", { name: "Color scheme" }));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
}

test("the color scheme follows the system until one is chosen, and the choice is kept", async () => {
  matchingMedia.add("(prefers-color-scheme: dark)");
  const first = renderApp(<ColorSchemeMenu />);
  expect(scheme()).toBe("dark");

  await choose(/Light/);
  expect(scheme()).toBe("light");
  expect(localStorage.getItem(COLOR_SCHEME_KEY)).toBe("light");

  // A later visit starts with the stored choice.
  first.unmount();
  renderApp(<ColorSchemeMenu />);
  expect(scheme()).toBe("light");

  await choose(/Auto/);
  expect(localStorage.getItem(COLOR_SCHEME_KEY)).toBe("auto");
  expect(scheme()).toBe("dark");
});
