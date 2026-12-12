import "dotenv/config";
import { z } from "zod";

// An optional setting left empty (`SENTRY_DSN=` in .env, or a blank field in a dashboard) counts as
// not set, instead of failing as an invalid value.
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

const baseSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  DIRECT_URL: optional(z.string().url()),
  FRONTEND_ORIGIN: z.string().url(),
  GUEST_TOKEN_SECRET: z.string().min(32),
  // Shared with the Next.js server, which calls this API for its players. With it, the API trusts the
  // player IP that server forwards, so rate limits count each player instead of the Next.js server.
  FRONTEND_PROXY_SECRET: optional(z.string().min(32)),
  // Sentry project DSN. Without it, errors are only logged (decided 2026-12-12).
  SENTRY_DSN: optional(z.url()),
});

// Production must be set up safely, or the server refuses to start (security review, 2026-12-12):
// without the proxy secret every player would share the Next.js server's IP and its rate limits,
// and the frontend must be served over HTTPS.
export const envSchema = baseSchema.superRefine((env, ctx) => {
  if (env.NODE_ENV !== "production") return;
  if (!env.FRONTEND_PROXY_SECRET) {
    ctx.addIssue({
      code: "custom",
      path: ["FRONTEND_PROXY_SECRET"],
      message: "Required in production",
    });
  }
  if (!env.FRONTEND_ORIGIN.startsWith("https://")) {
    ctx.addIssue({
      code: "custom",
      path: ["FRONTEND_ORIGIN"],
      message: "Must be an https:// address in production",
    });
  }
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", z.flattenError(parsed.error).fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
