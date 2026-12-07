import { createServer } from "node:http";
import { Server } from "socket.io";
import { app } from "./app.js";
import { env } from "./config/env.js";

const httpServer = createServer(app);

const io = new Server(httpServer, {
  cors: { origin: env.FRONTEND_ORIGIN },
  maxHttpBufferSize: 10_000,
});

io.on("connection", (socket) => {
  console.log(`socket connected: ${socket.id}`);
});

httpServer.listen(env.PORT, () => {
  console.log(`QuickDraw API listening on http://localhost:${env.PORT}`);
});
