import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist", "src/generated"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Allow intentionally unused parameters when prefixed with `_` (e.g. Express's `_next`).
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    // The game engine is pure game rules (guide Phase 3): no database, no sockets, no Express.
    files: ["src/modules/games/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/generated/**",
                "**/db/**",
                "@prisma/*",
                "socket.io",
                "socket.io-client",
                "express",
              ],
              message:
                "The game engine must stay pure: return effects instead of using the database or sockets.",
            },
          ],
        },
      ],
    },
  },
);
