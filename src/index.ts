/**
 * Process entrypoint. nginx handles TLS on 443 and reverse-proxies (including
 * WebSockets) to 127.0.0.1:8080, so PORT defaults to 8080 to match that config.
 * If you change it here, update the nginx proxy_pass target to match.
 *
 * The /media WebSocket server shares the same http.Server as Express
 * (Express has no native WS support).
 */

import http from "node:http";
import { WebSocketServer } from "ws";
import { createApp } from "./app.js";
import { settings } from "./config.js";
import * as db from "./knowledge/db.js";
import { baseLogger } from "./obs/logger.js";
import { handleMediaStream } from "./telephony/mediaStream.js";

async function main(): Promise<void> {
  settings.require();
  await db.openPool();

  const app = createApp();
  const server = http.createServer(app);

  const wss = new WebSocketServer({ server, path: "/media" });
  wss.on("connection", handleMediaStream);

  server.listen(settings.port, "0.0.0.0", () => {
    baseLogger.info(`[Company] Voice Agent listening on 0.0.0.0:${settings.port}`);
  });

  const shutdown = async (): Promise<void> => {
    server.close();
    await db.closePool();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((err) => {
  baseLogger.error({ err }, "fatal startup error");
  process.exit(1);
});
