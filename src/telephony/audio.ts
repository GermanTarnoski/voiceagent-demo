/**
 * Wire-format translation only — keeps the rest of the codebase in raw mulaw Buffers, never base64/JSON.
 *
 * Telnyx frame formats (PCMU/mulaw 8 kHz, 20 ms = 160 bytes):
 *   inbound   {"event":"media","media":{"payload":"<base64>", ...}}
 *   outbound  {"event":"media","media":{"payload":"<base64>"}}
 *   clear     {"event":"clear"}   // drops Telnyx's outbound buffer
 */

import { FRAME_MS, SAMPLE_RATE_HZ } from "../config.js";

// 8000 Hz * 0.02 s * 1 byte/sample (8-bit mulaw) = 160 bytes per outbound frame.
const FRAME_BYTES = (SAMPLE_RATE_HZ * FRAME_MS) / 1000;

export interface InboundMediaFrame {
  event: "media";
  media: { payload: string; [key: string]: unknown };
  [key: string]: unknown;
}

export function decodeInbound(frame: InboundMediaFrame): Buffer {
  return Buffer.from(frame.media.payload, "base64");
}

/** The frame that tells Telnyx to drop any buffered outbound audio. Sent on
 * barge-in so the agent stops talking the instant the caller does. */
export function clearFrame(): string {
  return JSON.stringify({ event: "clear" });
}

/** A mark frame sent after audio. Telnyx echoes it back once the preceding
 * audio finishes playing, letting us know exactly when the caller can hear
 * silence and barge-in detection should stop. */
export function markFrame(name: string): string {
  return JSON.stringify({ event: "mark", mark: { name } });
}

function mediaFrame(chunk: Buffer): string {
  return JSON.stringify({ event: "media", media: { payload: chunk.toString("base64") } });
}

/**
 * Stateful outbound framer that carries a residual buffer across chunks.
 *
 * TTS audio arrives in arbitrarily-sized chunks (one per ElevenLabs stream
 * read), so framing each chunk independently via `frameOutbound` would emit
 * ragged trailing frames. `push()` accumulates bytes and emits only complete
 * FRAME_BYTES frames; `flush()` emits any leftover remainder (e.g. on stream
 * end or barge-in) and resets the buffer.
 */
export class OutboundFramer {
  private residual: Buffer = Buffer.alloc(0);

  /** Emits complete frames; carries any remainder over to the next call. */
  push(audioMulaw: Buffer): string[] {
    const buf = this.residual.length > 0 ? Buffer.concat([this.residual, audioMulaw]) : audioMulaw;

    const frames: string[] = [];
    let i = 0;
    for (; i + FRAME_BYTES <= buf.length; i += FRAME_BYTES) {
      frames.push(mediaFrame(buf.subarray(i, i + FRAME_BYTES)));
    }
    this.residual = i < buf.length ? Buffer.from(buf.subarray(i)) : Buffer.alloc(0);
    return frames;
  }

  /** Emit any buffered remainder as a final (short) frame and reset. */
  flush(): string[] {
    if (this.residual.length === 0) return [];
    const frame = mediaFrame(this.residual);
    this.residual = Buffer.alloc(0);
    return [frame];
  }
}
