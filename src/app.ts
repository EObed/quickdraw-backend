import cors from "cors";
import express from "express";
import { env } from "./config/env.js";

export const app = express();

app.set("trust proxy", 1);
app.use(cors({ origin: env.FRONTEND_ORIGIN }));
app.use(express.json({ limit: "10kb" }));

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});
