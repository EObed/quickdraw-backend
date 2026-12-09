import { defineConfig } from "vitest/config";
import { TEST_ENV } from "./src/test/test-env.js";

export default defineConfig({
  test: {
    // Every test file sees these instead of .env, so tests never touch the dev database.
    env: TEST_ENV,
    globalSetup: "./src/test/global-setup.ts",
    // All test files share one database, so run them one after another.
    fileParallelism: false,
  },
});
