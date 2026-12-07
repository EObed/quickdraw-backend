import cors from "cors";
import express from "express";
import { pinoHttp } from "pino-http";
import { env } from "./config/env.js";
import { logger } from "./utils/logger.js";

export const app = express();

app.set("trust proxy", 1);
app.use(pinoHttp({ logger }));
app.use(cors({ origin: env.FRONTEND_ORIGIN }));
app.use(express.json({ limit: "10kb" }));

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});
