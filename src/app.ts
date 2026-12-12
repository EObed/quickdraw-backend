import cors from "cors";
import express from "express";
import { pinoHttp } from "pino-http";
import { env } from "./config/env.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { questionsRouter } from "./modules/questions/questions.routes.js";
import { roomsRouter } from "./modules/rooms/rooms.routes.js";
import { logger } from "./utils/logger.js";

export const app = express();

app.set("trust proxy", 1);
// Don't tell every caller which framework this is (security review, 2026-12-12).
app.disable("x-powered-by");
app.use(pinoHttp({ logger }));
app.use(cors({ origin: env.FRONTEND_ORIGIN }));
app.use(express.json({ limit: "10kb" }));

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.use("/api", questionsRouter);
app.use("/api", roomsRouter);

// These two must stay last: unknown URLs, then every error.
app.use(notFoundHandler);
app.use(errorHandler);
