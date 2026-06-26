/**
 * startStreaming parameters — each has a non-obvious default that would break the call:
 *   stream_bidirectional_mode:"rtp"         — enables the return path (default is mp3, Telnyx ignores audio)
 *   stream_bidirectional_codec:"PCMU"       — mulaw, matches ElevenLabs ulaw_8000
 *   stream_bidirectional_target_legs:"self" — plays to caller (default "opposite" is silent on un-bridged calls)
 *   stream_track:"inbound_track"            — only the caller's audio goes to Deepgram
 */

import { settings } from "../config.js";

async function post(path: string, jsonBody?: unknown): Promise<unknown> {
  const resp = await fetch(`${settings.telnyxApiBase}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${settings.telnyxApiKey}`,
      "Content-Type": "application/json",
    },
    body: jsonBody !== undefined ? JSON.stringify(jsonBody) : undefined,
  });
  if (!resp.ok) {
    throw new Error(`Telnyx ${path} failed: ${resp.status} ${await resp.text()}`);
  }
  return resp.json();
}

export async function answer(callControlId: string): Promise<void> {
  await post(`/calls/${callControlId}/actions/answer`);
}

export async function startStreaming(callControlId: string): Promise<void> {
  await post(`/calls/${callControlId}/actions/streaming_start`, {
    stream_url: settings.streamWsUrl,
    stream_track: "inbound_track",
    stream_bidirectional_mode: "rtp",
    stream_bidirectional_codec: "PCMU",
    stream_bidirectional_target_legs: "self",
  });
}

export async function hangup(callControlId: string): Promise<void> {
  await post(`/calls/${callControlId}/actions/hangup`);
}
