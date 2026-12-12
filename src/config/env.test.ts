import { describe, expect, it } from "vitest";
import { envSchema } from "./env.js";

const base = {
  DATABASE_URL: "postgresql://user:password@localhost:5432/quickdraw",
  FRONTEND_ORIGIN: "http://localhost:3000",
  GUEST_TOKEN_SECRET: "x".repeat(32),
};
const production = {
  ...base,
  NODE_ENV: "production",
  FRONTEND_ORIGIN: "https://quickdraw.example.com",
  FRONTEND_PROXY_SECRET: "y".repeat(32),
};
const problems = (source: object) => {
  const result = envSchema.safeParse(source);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
};

describe("envSchema", () => {
  it("lets development run without a proxy secret, over http", () => {
    expect(problems({ ...base, NODE_ENV: "development" })).toEqual([]);
  });

  it("accepts a safe production setup", () => {
    expect(problems(production)).toEqual([]);
  });

  it("refuses production without the proxy secret", () => {
    expect(problems({ ...production, FRONTEND_PROXY_SECRET: undefined })).toEqual([
      "FRONTEND_PROXY_SECRET",
    ]);
  });

  it("treats an empty optional setting as not set", () => {
    const result = envSchema.safeParse({
      ...base,
      NODE_ENV: "development",
      DIRECT_URL: "",
      FRONTEND_PROXY_SECRET: "",
      SENTRY_DSN: "",
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      DIRECT_URL: undefined,
      FRONTEND_PROXY_SECRET: undefined,
      SENTRY_DSN: undefined,
    });
  });

  it("still refuses an empty proxy secret in production", () => {
    expect(problems({ ...production, FRONTEND_PROXY_SECRET: "" })).toEqual([
      "FRONTEND_PROXY_SECRET",
    ]);
  });

  it("refuses production with a frontend that isn't https", () => {
    expect(problems({ ...production, FRONTEND_ORIGIN: "http://quickdraw.example.com" })).toEqual([
      "FRONTEND_ORIGIN",
    ]);
  });
});
