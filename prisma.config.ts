import "dotenv/config";
import { defineConfig } from "prisma/config";

// Migrations use the direct connection; the app uses the pooled DATABASE_URL (guide G25).
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: process.env["DIRECT_URL"] ?? process.env["DATABASE_URL"],
  },
});
