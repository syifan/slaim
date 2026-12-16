/** What jsdom lacks and Mantine needs, and a clean slate between tests. */
import { notifications } from "@mantine/notifications";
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
  // The notifications are kept outside React: one test's would show, or fill the queue, in the next.
  notifications.clean();
  notifications.cleanQueue();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
