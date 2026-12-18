import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { renderApp } from "../test/render.tsx";
import { matchingMedia } from "../test/setup.ts";
import { DataTable, NARROW, type Column } from "./DataTable.tsx";

interface Row {
  id: number;
  name: string;
  note: string;
}
const rows: Row[] = [
  { id: 1, name: "alpha", note: "first" },
  { id: 2, name: "beta", note: "" },
];
const columns: Column<Row>[] = [
  { header: "Name", title: true, cell: (r) => r.name },
  { header: "Note", cell: (r) => r.note },
];
const table = (props: Partial<Parameters<typeof DataTable<Row>>[0]> = {}) => (
  <DataTable rows={rows} columns={columns} rowKey={(r) => r.id} empty="Nothing here." {...props} />
);

test("a wide screen gets a table", () => {
  renderApp(table());
  expect(screen.getByRole("table")).toBeTruthy();
  expect(screen.getAllByRole("columnheader").map((th) => th.textContent)).toEqual(["Name", "Note"]);
  expect(screen.getAllByRole("row")).toHaveLength(3);
});

test("a narrow screen gets a card per row, with labelled values and no empty ones", () => {
  matchingMedia.add(NARROW);
  renderApp(table());
  expect(screen.queryByRole("table")).toBeNull();
  const cards = screen.getByTestId("card-list").children;
  expect(cards).toHaveLength(2);
  expect(within(cards[0] as HTMLElement).getByText("alpha")).toBeTruthy();
  expect(within(cards[0] as HTMLElement).getByText("Note")).toBeTruthy();
  expect(within(cards[0] as HTMLElement).getByText("first")).toBeTruthy();
  // beta has no note, so its card does not show the label either.
  expect(within(cards[1] as HTMLElement).queryByText("Note")).toBeNull();
});

test("loading, empty and failed states", () => {
  const { unmount } = renderApp(table({ rows: undefined }));
  expect(screen.getByLabelText("Loading")).toBeTruthy();
  unmount();
  const empty = renderApp(table({ rows: [] }));
  expect(screen.getByText("Nothing here.")).toBeTruthy();
  empty.unmount();
  renderApp(table({ rows: undefined, error: new Error("the head is down") }));
  expect(screen.getByRole("alert").textContent).toContain("the head is down");
});

test("rows can be opened by click, in both layouts", async () => {
  const onRowClick = vi.fn();
  const wide = renderApp(table({ onRowClick }));
  await userEvent.click(screen.getByText("alpha"));
  expect(onRowClick).toHaveBeenLastCalledWith(rows[0]);
  wide.unmount();
  matchingMedia.add(NARROW);
  renderApp(table({ onRowClick }));
  await userEvent.click(screen.getByText("beta"));
  expect(onRowClick).toHaveBeenLastCalledWith(rows[1]);
});

test("a failed refresh keeps the rows and says how old they are", () => {
  const at = new Date(2026, 0, 2, 3, 4, 5).getTime();
  const stale = renderApp(table({ error: new Error("the head is down"), updatedAt: at }));
  expect(screen.getByText("alpha")).toBeTruthy();
  const warning = screen.getByText("Could not refresh").closest("[role=status]")!;
  expect(warning.textContent).toContain(new Date(at).toLocaleTimeString());
  expect(warning.textContent).toContain("the head is down");
  stale.unmount();

  // Also when the old data is an empty list.
  renderApp(table({ rows: [], error: new Error("the head is down"), updatedAt: at }));
  expect(screen.getByText("Nothing here.")).toBeTruthy();
  expect(screen.getByText("Could not refresh")).toBeTruthy();
});

test("a sortable column sorts when its header is selected: numbers largest first, then the other way", async () => {
  const scored: Column<Row>[] = [
    { header: "Name", title: true, cell: (r) => r.name, sort: (a, b) => a.name.localeCompare(b.name) },
    { header: "Score", align: "right", cell: (r) => r.id * 10, sort: (a, b) => a.id - b.id },
  ];
  renderApp(<DataTable rows={[...rows, { id: 3, name: "gamma", note: "" }]} columns={scored} rowKey={(r) => r.id} empty="" defaultSort={{ by: "Name", descending: false }} />);
  const names = () => screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[0]!.textContent);
  expect(names()).toEqual(["alpha", "beta", "gamma"]);
  expect(screen.getByRole("columnheader", { name: /Name/ }).getAttribute("aria-sort")).toBe("ascending");

  await userEvent.click(screen.getByRole("button", { name: /Score/ }));
  expect(names()).toEqual(["gamma", "beta", "alpha"]);
  expect(screen.getByRole("columnheader", { name: /Score/ }).getAttribute("aria-sort")).toBe("descending");
  await userEvent.click(screen.getByRole("button", { name: /Score/ }));
  expect(names()).toEqual(["alpha", "beta", "gamma"]);
});
