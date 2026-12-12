import { defineConfig } from "vitest/config";
import { TEST_ENV } from "./src/test/test-env.js";

export default defineConfig({
  test: {
    // Every test file sees these instead of .env, so tests never touch the dev database.
    env: TEST_ENV,
    globalSetup: "./src/test/global-setup.ts",
    // Only the TypeScript sources: never a compiled copy in dist/.
    include: ["src/**/*.test.ts"],
    // All test files share one database, so run them one after another.
    fileParallelism: false,
    // Used by `pnpm test:coverage`: which app code no test runs. Tests and generated code don't count.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/generated/**", "src/test/**", "**/*.test.ts", "**/engine-test-helpers.ts"],
      reporter: ["text", "html"],
    },
  },
});
