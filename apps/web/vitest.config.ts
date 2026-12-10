import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  esbuild: {
    jsx: "automatic",
  },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Node 25+ adds its own global localStorage (undefined without --localstorage-file),
    // which hides jsdom's in the test workers.
    poolOptions: { forks: { execArgv: ["--no-webstorage"] } },
  },
});
