import { createServer } from "node:http";
import { Server } from "socket.io";
import { app } from "./app.js";
import { env } from "./config/env.js";
import { logger } from "./utils/logger.js";

const httpServer = createServer(app);

const io = new Server(httpServer, {
  cors: { origin: env.FRONTEND_ORIGIN },
  maxHttpBufferSize: 10_000,
});

io.on("connection", (socket) => {
  logger.debug({ socketId: socket.id }, "socket connected");
});

httpServer.listen(env.PORT, () => {
  logger.info(`QuickDraw API listening on http://localhost:${env.PORT}`);
});
