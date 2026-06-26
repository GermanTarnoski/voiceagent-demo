/**
 * Call Control events only. Audio never flows here, that's /media.
 *
 * Lifecycle:
 *   call.initiated (incoming) → answer
 *   call.answered             → start media stream (Telnyx then opens /media)
 *   call.hangup               → tear down dialog session
 */

import type { Request, Response } from "express";
import { registry } from "../dialog/session.js";
import { baseLogger } from "../obs/logger.js";
import * as telnyxClient from "./telnyxClient.js";

/** Entry for POST /webhooks. Always returns 200 quickly; Telnyx retries on
 * non-2xx, so command failures are logged, not surfaced as HTTP errors. */
export async function handleWebhook(req: Request, res: Response): Promise<void> {
  const event = req.body?.data ?? {};
  const eventType = event.event_type;
  const payload = event.payload ?? {};
  const callControlId = payload.call_control_id;

  try {
    if (eventType === "call.initiated" && payload.direction === "incoming") {
      await telnyxClient.answer(callControlId);
    } else if (eventType === "call.answered") {
      await telnyxClient.startStreaming(callControlId);
    } else if (eventType === "call.hangup") {
      await onHangup(callControlId, payload);
    }
  } catch (err) {
    baseLogger.error({ eventType, err }, "webhook handler error");
  }

  res.json({ ok: true });
}

/** The media socket also evicts the session on close. This covers the case
 * where the control-plane event arrives first (or the media socket never opened). */
async function onHangup(callControlId: string, _payload: Record<string, unknown>): Promise<void> {
  const session = registry.remove(callControlId);
  session?.close();
}
