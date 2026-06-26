/**
 * Routes:
 *   POST /webhooks  — Telnyx Call Control events
 *   GET  /health    — nginx liveness probe
 *
 * /media WebSocket is NOT wired here — Express has no native WS support;
 * it's attached to the http.Server in index.ts.
 */

import express, { type Express } from "express";
import { handleWebhook } from "./telephony/webhooks.js";

export function createApp(): Express {
  const app = express();
  app.use(express.json());

  app.post("/webhooks", handleWebhook);

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  return app;
}
