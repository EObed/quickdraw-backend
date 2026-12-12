// Settings for `pnpm test`, used by vitest.config.ts and the global setup. These are throwaway
// local values, safe to commit; CI uses the same ones. Set TEST_DATABASE_URL to use another database.
const TEST_DATABASE_URL =
  process.env["TEST_DATABASE_URL"] ??
  "postgresql://postgres:postgres@localhost:5432/quickdraw_test";

export const TEST_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: TEST_DATABASE_URL,
  DIRECT_URL: TEST_DATABASE_URL,
  FRONTEND_ORIGIN: "http://localhost:3000",
  GUEST_TOKEN_SECRET: "test-only-secret-at-least-32-characters-long",
  FRONTEND_PROXY_SECRET: "test-only-proxy-secret-at-least-32-characters",
  // Empty means off: tests never send errors to Sentry, even when .env has a real DSN.
  SENTRY_DSN: "",
};
