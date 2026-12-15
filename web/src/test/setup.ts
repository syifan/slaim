/** What jsdom lacks and Mantine needs, and a clean slate between tests. */
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

/** Media queries that match; tests set this to choose the screen width or the system color scheme. */
export const matchingMedia = new Set<string>();

beforeEach(() => {
  matchingMedia.clear();
  localStorage.clear();
  document.documentElement.removeAttribute("data-mantine-color-scheme");
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: matchingMedia.has(query),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
