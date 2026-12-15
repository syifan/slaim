import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "server", include: ["test/*.test.ts"] } },
      {
        plugins: [react()],
        // `css`: the theme test reads the stylesheet to check the colors it assigns.
        test: { name: "web", include: ["web/src/**/*.test.{ts,tsx}"], environment: "jsdom", setupFiles: ["web/src/test/setup.ts"], css: true },
      },
    ],
  },
});
