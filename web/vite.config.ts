import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `npm run dev:web` serves the site with hot reload and passes API calls to a
// head running on the default port.
const head = "http://127.0.0.1:8420";

export default defineConfig({
  plugins: [react()],
  server: { proxy: { "/api": head, "/llms.txt": head, "/join.sh": head } },
});
