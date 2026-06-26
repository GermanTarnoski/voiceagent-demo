/**
 * Per-call Deepgram Nova-3 streaming transcription with reconnect/backoff.
 *
 * Emits a discriminated SttEvent union:
 *   interim        — revisable hypothesis (drives barge-in if ≥2 words)
 *   final          — settled transcript for a phrase
 *   utterance_end  — Deepgram declares the caller has finished speaking
 *   speech_started — VAD detects the caller started speaking (not used for barge-in)
 *
 * Turn-end = ≥1 final since last turn + utterance_end (or speech_final:true).
 * Barge-in = interim ≥2 words, while SPEAKING.
 *
 * If the Deepgram WebSocket drops mid-call (network blip, server-side close),
 * the transcriber reconnects with exponential backoff (500ms, 1s, 2s, 4s, 8s,
 * 16s). Audio arriving during reconnect is queued and replayed once the new
 * connection is open. Max 6 attempts; after that the transcriber stays closed
 * (call continues without STT — better than crashing the process).
 */

import { DeepgramClient } from "@deepgram/sdk";
import { settings, DEEPGRAM_ENCODING, SAMPLE_RATE_HZ, CHANNELS } from "../config.js";

export type SttEvent =
  | { type: "interim"; text: string }
  | { type: "final"; text: string; speechFinal: boolean }
  | { type: "utterance_end" }
  | { type: "speech_started" }
  | { type: "warn"; message: string }
  | { type: "error"; message: string }
  | { type: "stt_failed" };

export interface CallTranscriberOptions {
  model?: string;
  language?: string;
}

/** Streams one call's audio to Deepgram and emits SttEvents. */
export class CallTranscriber {
  private readonly onEvent: (e: SttEvent) => void;
  private readonly encoding: string;
  private readonly sampleRate: number;
  private readonly channels: number;
  private readonly model: string;
  private readonly language: string;
  private readonly client: DeepgramClient;

  private connection: Awaited<ReturnType<DeepgramClient["listen"]["v1"]["connect"]>> | null = null;
  private ready = false;
  private pendingAudio: Buffer[] = [];
  private closed = false;

  private reconnectAttempts = 0;
  private reconnecting = false;
  private readonly MAX_RECONNECT_ATTEMPTS = 6;
  private readonly BASE_DELAY_MS = 500;

  constructor(onEvent: (e: SttEvent) => void, opts: CallTranscriberOptions = {}) {
    this.onEvent = onEvent;
    this.encoding = DEEPGRAM_ENCODING;
    this.sampleRate = SAMPLE_RATE_HZ;
    this.channels = CHANNELS;
    this.model = opts.model ?? settings.deepgramModel;
    this.language = opts.language ?? "en";
    this.client = new DeepgramClient({ apiKey: settings.deepgramApiKey });

    this.connect().catch((err) =>
      this.onEvent({ type: "error", message: `initial connect failed: ${err}` })
    );
  }

  private async connect(): Promise<void> {
    if (this.closed) return;

    const connection = await this.client.listen.v1.connect({
      Authorization: `Token ${settings.deepgramApiKey}`,
      model: this.model,
      language: this.language,
      encoding: this.encoding,
      sample_rate: String(this.sampleRate),
      channels: String(this.channels),
      smart_format: "true",
      interim_results: "true",
      utterance_end_ms: String(settings.utteranceEndMs),
      vad_events: "true",
      endpointing: String(settings.endpointingMs),
      punctuate: "true",
    });

    this.connection = connection;

    connection.on("open", () => {
      this.ready = true;
      this.reconnectAttempts = 0;
      for (const chunk of this.pendingAudio) connection.sendMedia(chunk);
      this.pendingAudio = [];
    });

    connection.on("message", (data: any) => {
      const msgType: string = data?.type ?? "";

      if (msgType === "Results") {
        const text: string = data.channel?.alternatives?.[0]?.transcript ?? "";
        if (!text) return;
        const isFinal: boolean = data.is_final ?? false;
        const speechFinal: boolean = data.speech_final ?? false;

        if (isFinal) {
          this.onEvent({ type: "final", text, speechFinal });
        } else {
          this.onEvent({ type: "interim", text });
        }
      } else if (msgType === "UtteranceEnd") {
        this.onEvent({ type: "utterance_end" });
      } else if (msgType === "SpeechStarted") {
        this.onEvent({ type: "speech_started" });
      }
    });

    connection.on("error", (err: Error) => {
      if (!this.closed) {
        this.onEvent({ type: "error", message: `Deepgram error: ${err}` });
      }
    });

    // Reconnect on unexpected close (network blip, server-side close).
    connection.on("close", () => {
      if (this.closed) return;
      this.ready = false;
      this.connection = null;
      void this.scheduleReconnect();
    });

    connection.connect();
    await connection.waitForOpen();
  }

  private async scheduleReconnect(): Promise<void> {
    if (this.closed) return;
    // connect() can fail before the "close" handler is wired up (e.g. the
    // socket never opens), which would otherwise call back in here a second
    // time alongside our own retry loop below — collapse to one.
    if (this.reconnecting) return;
    this.reconnecting = true;

    try {
      // Loop instead of recursing so a connect() throw retries in place
      // without re-entering (and bouncing off) this guard.
      while (!this.closed && this.reconnectAttempts < this.MAX_RECONNECT_ATTEMPTS) {
        const delay = this.BASE_DELAY_MS * Math.pow(2, this.reconnectAttempts);
        this.reconnectAttempts++;
        this.onEvent({
          type: "warn",
          message: `Deepgram connection closed — reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${this.MAX_RECONNECT_ATTEMPTS})`,
        });

        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        if (this.closed) return;

        try {
          await this.connect();
          return; // connected (or already closed mid-connect)
        } catch (err) {
          this.onEvent({ type: "error", message: `reconnect attempt failed: ${err}` });
          // loop again with the next backoff step
        }
      }

      if (!this.closed) {
        this.onEvent({
          type: "error",
          message: `Deepgram reconnect exhausted after ${this.reconnectAttempts} attempts`,
        });
        this.onEvent({ type: "stt_failed" });
      }
    } finally {
      this.reconnecting = false;
    }
  }

  feed(audioBytes: Buffer): void {
    if (this.connection && this.ready) {
      this.connection.sendMedia(audioBytes);
    } else {
      this.pendingAudio.push(audioBytes);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingAudio = [];
    if (this.connection) {
      try {
        this.connection.sendFinalize({ type: "Finalize" });
        this.connection.sendCloseStream({ type: "CloseStream" });
      } catch {
        // ignore errors on close
      }
    }
  }
}
