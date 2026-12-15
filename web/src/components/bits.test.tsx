import { Button } from "@mantine/core";
import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { renderApp } from "../test/render.tsx";
import { BRAND, DANGER, TONE_COLOR } from "../theme.ts";
import { LoginLifetimeContext } from "../api/hooks.ts";
import { NumberField, Usage } from "./bits.tsx";
import { DownloadButton } from "./FileList.tsx";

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

function quotaField(value: number | null) {
  const onCommit = vi.fn();
  const onClear = vi.fn();
  renderApp(<NumberField label="Quota" value={value} onCommit={onCommit} onClear={onClear} />);
  return { input: screen.getByLabelText<HTMLInputElement>("Quota"), onCommit, onClear };
}

test("a number field commits a new number, and clears only when emptied on purpose", async () => {
  const { input, onCommit, onClear } = quotaField(8);
  await userEvent.clear(input);
  await userEvent.type(input, "16");
  fireEvent.blur(input);
  expect(onCommit).toHaveBeenCalledExactlyOnceWith(16);

  await userEvent.clear(input);
  fireEvent.blur(input);
  expect(onClear).toHaveBeenCalledTimes(1);
});

test("a number field keeps the value when what was typed is not a number", () => {
  const { input, onCommit, onClear } = quotaField(8);
  // As a browser reports "-" or "1e" in a number input: an empty value, flagged as bad input.
  fireEvent.change(input, { target: { value: "" } });
  Object.defineProperty(input, "validity", { configurable: true, value: { badInput: true } });
  fireEvent.blur(input);
  expect(onClear).not.toHaveBeenCalled();
  expect(onCommit).not.toHaveBeenCalled();
  expect(input.value).toBe("8");
  expect(screen.getByText("Not a number; unchanged")).toBeTruthy();

  // The message goes with the next edit.
  Object.defineProperty(input, "validity", { configurable: true, value: { badInput: false } });
  fireEvent.change(input, { target: { value: "9" } });
  expect(screen.queryByText("Not a number; unchanged")).toBeNull();
  fireEvent.blur(input);
  expect(onCommit).toHaveBeenCalledExactlyOnceWith(9);
});

test("a download that fails is reported, unless its login has ended meanwhile", async () => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "no such file" }), { status: 404 }));
  const lifetime = { ended: false };
  renderApp(
    <LoginLifetimeContext value={lifetime}>
      <DownloadButton path="/api/tasks/1/files/out" filename="out">Download</DownloadButton>
    </LoginLifetimeContext>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(await screen.findByText("no such file")).toBeTruthy();

  lifetime.ended = true;
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "late failure" }), { status: 502 }));
  await userEvent.click(screen.getByRole("button", { name: "Download" }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByText("late failure")).toBeNull();
});
