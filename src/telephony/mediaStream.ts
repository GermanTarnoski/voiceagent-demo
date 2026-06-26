/**
 * The /media WebSocket — the call's audio plane.
 *
 * ElevenLabs chunks arrive in arbitrary sizes, so each is not framed independently.
 * OutboundFramer accumulates bytes
 * across chunks and emits only complete frames; remainder is flushed on stream end or interrupt.
 */

import type { WebSocket } from "ws";
import { type AudioSink, DialogSession, registry } from "../dialog/session.js";
import * as audio from "./audio.js";

export class WebSocketAudioSink implements AudioSink {
  private readonly framer = new audio.OutboundFramer();

  constructor(private readonly ws: WebSocket) {}

  /** Frames audioMulaw and sends to Telnyx; partial frames are buffered to the next call. */
  async play(audioMulaw: Buffer): Promise<void> {
    for (const frame of this.framer.push(audioMulaw)) this.ws.send(frame);
  }

  /** Flush any residual bytes, then clear Telnyx's outbound buffer on barge-in. */
  async interrupt(): Promise<void> {
    for (const frame of this.framer.flush()) this.ws.send(frame);
    this.ws.send(audio.clearFrame());
  }

  /** Send a mark to Telnyx. It will be echoed back once the preceding audio
   * finishes playing. Use with DialogSession.feedMark() to track playback end. */
  sendMark(name: string): void {
    this.ws.send(audio.markFrame(name));
  }
}

export function handleMediaStream(ws: WebSocket): void {
  let session: DialogSession | null = null;

  ws.on("message", (data) => {
    let frame: any;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      return;
    }
    const event = frame.event;

    if (event === "start") {
      const start = frame.start ?? {};
      session = new DialogSession({
        callControlId: start.call_control_id ?? "",
        callerNumber: start.from ?? "",
        sink: new WebSocketAudioSink(ws),
      });
      registry.add(session);
      void session.begin();
    } else if (event === "media" && session !== null) {
      session.feedAudio(audio.decodeInbound(frame));
    } else if (event === "mark" && session !== null) {
      session.feedMark(frame.mark?.name ?? "");
    } else if (event === "stop") {
      ws.close();
    }
  });

  const teardown = () => {
    if (session !== null) {
      registry.remove(session.callControlId);
      session.close();
      session = null;
    }
  };

  ws.on("close", teardown);
  ws.on("error", teardown);
}
