import { execSync } from "node:child_process";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import { TEST_ENV } from "./test-env.js";

// Creates the test database if it doesn't exist yet. Connects to the built-in "postgres" database to do it.
async function createDatabaseIfMissing(databaseUrl: string): Promise<void> {
  const url = new URL(databaseUrl);
  const name = url.pathname.slice(1);
  if (!/^\w+$/.test(name)) throw new Error(`Unexpected test database name: ${name}`);

  url.pathname = "/postgres";
  const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
  try {
    const found = await admin.$queryRaw<
      unknown[]
    >`SELECT 1 FROM pg_database WHERE datname = ${name}`;
    if (found.length === 0) await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.$disconnect();
  }
}

// Runs once before all test files: makes sure the test database exists, is fully migrated and has the questions.
export default async function setup(): Promise<void> {
  await createDatabaseIfMissing(TEST_ENV.DATABASE_URL);

  const env = { ...process.env, ...TEST_ENV };
  execSync("pnpm exec prisma migrate deploy", { env, stdio: "inherit" });
  execSync("pnpm exec tsx src/scripts/seed.ts", { env, stdio: "inherit" });
}
