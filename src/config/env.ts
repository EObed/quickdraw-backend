import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  DIRECT_URL: z.string().url().optional(),
  FRONTEND_ORIGIN: z.string().url(),
  GUEST_TOKEN_SECRET: z.string().min(32),
  // Shared with the Next.js server, which calls this API for its players. With it, the API trusts the
  // player IP that server forwards, so rate limits count each player instead of the Next.js server.
  FRONTEND_PROXY_SECRET: z.string().min(32).optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", z.flattenError(parsed.error).fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
