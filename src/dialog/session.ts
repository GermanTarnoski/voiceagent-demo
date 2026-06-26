/**
 * DialogSession — the brain of one phone call.
 *
 * Implements the explicit DialogState machine:
 *   IDLE → GREETING → LISTENING → PROCESSING → SPEAKING → INTERRUPTED → LISTENING
 *
 * Turn-end signal: ≥1 final since last turn + UtteranceEnd (or speech_final).
 * Barge-in: interim ≥2 words while SPEAKING → abort + clear.
 * Caller recognition: eager on 'start' frame — cached for the call's life.
 * Filler: played on first tool_use per turn — interruptible: barge-in
 *   during PROCESSING sends a Telnyx clear frame (stops filler audio) without
 *   aborting the in-flight LLM turn; caller utterance queues as pendingUtterance.
 *
 */

import Anthropic from "@anthropic-ai/sdk";
import { CallTranscriber, type SttEvent } from "../stt/transcriber.js";
import { respond, client, extractText } from "../llm/conversation.js";
import { classify, modelForIntent } from "../llm/router.js";
import { buildSystemPrompt, buildGreetingPrompt } from "../llm/prompts.js";
import { synthesize } from "../tts/elevenlabsClient.js";
import { recognizeCaller, type Caller } from "../knowledge/families.js";
import { getProgramsByIds, type Program } from "../knowledge/programs.js";
import { settings } from "../config.js";
import { hangup } from "../telephony/telnyxClient.js";
import { createCallLogger, event, startSpan, type CallLogger } from "../obs/logger.js";
import {
  fillerBuffers,
  FILLER_TEXTS,
  greetingFallbackBuffers,
  GREETING_FALLBACK_TEXTS,
  troubleBuffers,
  TROUBLE_TEXTS,
  sttFailedBuffers,
  STT_FAILED_TEXTS,
} from "../tts/fillerStore.js";

export interface AudioSink {
  play(audioMulaw: Buffer): Promise<void>;
  interrupt(): Promise<void>;
  sendMark(name: string): void;
}

export interface DialogSessionOptions {
  callControlId: string;
  callerNumber: string;
  sink: AudioSink;
}

enum DialogState {
  IDLE = "IDLE",
  GREETING = "GREETING",
  LISTENING = "LISTENING",
  PROCESSING = "PROCESSING",
  SPEAKING = "SPEAKING",
  INTERRUPTED = "INTERRUPTED",
}

export class DialogSession {
  readonly callControlId: string;
  readonly callerNumber: string;
  readonly sink: AudioSink;

  private state: DialogState = DialogState.IDLE;
  private readonly log: CallLogger;
  private readonly transcriber: CallTranscriber;
  private readonly history: Anthropic.MessageParam[] = [];
  private profile: Caller | null = null;
  private programs: Program[] = [];
  private systemPrompt = "";
  private closed = false;

  private utteranceBuffer = "";
  private hasFinalSinceLastTurn = false;

  // Per-turn barge-in controller — one AbortController per turn.
  private currentAc: AbortController | null = null;

  private pendingUtterance: string | null = null;

  // Pending mark resolvers keyed by mark name — resolved when Telnyx echoes
  // the mark back, signalling that preceding audio has finished playing.
  private readonly pendingMarks = new Map<string, () => void>();

  constructor(opts: DialogSessionOptions) {
    this.callControlId = opts.callControlId;
    this.callerNumber = opts.callerNumber;
    this.sink = opts.sink;
    this.log = createCallLogger(opts.callControlId, { from: opts.callerNumber });

    this.transcriber = new CallTranscriber((e) => this.onSttEvent(e));
  }

  /** Single choke point for state transitions — emits `state_changed` and
   * stamps the new state onto every subsequent log event. */
  private setState(to: DialogState): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    this.log.state = to;
    event(this.log, "state_changed", { from, to });
  }

  // --- transport-facing ---------------------------------------------------

  feedAudio(audioMulaw: Buffer): void {
    this.transcriber.feed(audioMulaw);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.currentAc?.abort();
    event(this.log, "call_ended", {});
    this.transcriber.close();
  }

  /** Called by the transport layer when Telnyx echoes a mark back, signalling
   * that the audio preceding that mark has finished playing on the call. */
  feedMark(name: string): void {
    this.pendingMarks.get(name)?.();
    this.pendingMarks.delete(name);
  }

  // --- STT event handler --------------------------------------------------

  private onSttEvent(e: SttEvent): void {
    switch (e.type) {
      case "interim": {
        const wordCount = e.text.trim().split(/\s+/).length;
        if (wordCount >= settings.bargeInWordThreshold) {
          if (this.state === DialogState.SPEAKING) void this.interrupt();
          else if (this.state === DialogState.PROCESSING) void this.sink.interrupt();
        }
        if (!this.hasFinalSinceLastTurn) {
          this.utteranceBuffer = e.text;
        }
        break;
      }

      case "final":
        this.utteranceBuffer = this.hasFinalSinceLastTurn
          ? (this.utteranceBuffer + " " + e.text).trim()
          : e.text;
        this.hasFinalSinceLastTurn = true;
        // speech_final = true on a Results message is equivalent to UtteranceEnd.
        if (e.speechFinal && this.utteranceBuffer.trim()) {
          this.dispatchTurn();
        }
        break;

      case "utterance_end":
        if (this.hasFinalSinceLastTurn && this.utteranceBuffer.trim()) {
          this.dispatchTurn();
        }
        break;

      case "warn":
        event(this.log, "error", { message: e.message }, "warn");
        break;

      case "error":
        event(this.log, "error", { message: e.message }, "error");
        break;

      case "stt_failed":
        event(this.log, "error", { message: "STT permanently unavailable — hanging up" }, "error");
        void this.playClip(sttFailedBuffers, STT_FAILED_TEXTS).then(() => hangup(this.callControlId));
        this.close();
        break;
    }
  }

  private dispatchTurn(): void {
    const text = this.utteranceBuffer.trim();
    this.utteranceBuffer = "";
    this.hasFinalSinceLastTurn = false;
    event(this.log, "caller_said", { text });

    if (this.state === DialogState.LISTENING) {
      void this.runTurn(text);
    } else if (this.isBusy()) {
      // Buffer — run after current turn completes.
      // GREETING: caller spoke during greeting; run after begin() sets LISTENING.
      // SPEAKING covers single-word finals that don't reach the ≥2-word barge-in threshold.
      // INTERRUPTED: brief cleanup window between SPEAKING and LISTENING.
      this.pendingUtterance = text;
      event(this.log, "utterance_queued", { text, blockedBy: this.state });
    }
  }

  /** True whenever the agent owns the audio channel and caller input must queue. */
  private isBusy(): boolean {
    return (
      this.state === DialogState.GREETING ||
      this.state === DialogState.PROCESSING ||
      this.state === DialogState.SPEAKING ||
      this.state === DialogState.INTERRUPTED
    );
  }

  // --- conversation control -----------------------------------------------

  async begin(): Promise<void> {
    event(this.log, "call_started", { from: this.callerNumber });
    this.setState(DialogState.GREETING);

    const ac = new AbortController();
    this.currentAc = ac;

    try {
      // Eager caller recognition — profile cached for the call's life.
      this.profile = await recognizeCaller(this.callerNumber);
      event(this.log, "caller_recognized", {
        name: this.profile ? `${this.profile.firstName}'s parent` : null,
      });
      if (this.profile?.children.length) {
        const allIds = this.profile.children.flatMap((c) => c.programIds);
        this.programs = await getProgramsByIds(allIds);
      }

      const callerContext = this.buildCallerContextBlock();
      this.systemPrompt = buildSystemPrompt(callerContext);

      let greetingText: string;
      if (settings.llmStub !== "off") {
        greetingText = "Thanks for calling [Company]!";
      } else {
        const greetingPrompt = buildGreetingPrompt(callerContext);
        const msg = await client().messages.create(
          {
            model: settings.haikuModel,
            max_tokens: settings.greetingMaxTokens,
            system: greetingPrompt,
            messages: [{ role: "user", content: "Greet the caller now." }],
          },
          { signal: ac.signal }
        );
        greetingText = extractText(msg.content);
      }

      if (greetingText) {
        await this.speak(greetingText);
      } else {
        await this.playClip(greetingFallbackBuffers, GREETING_FALLBACK_TEXTS);
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        event(this.log, "error", { message: `begin() error: ${err}` }, "error");
        await this.playClip(greetingFallbackBuffers, GREETING_FALLBACK_TEXTS);
      }
    } finally {
      if (this.currentAc === ac) this.currentAc = null;
    }

    if (this.closed) return;
    this.setState(DialogState.LISTENING);

    const pending = this.pendingUtterance;
    if (pending) {
      this.pendingUtterance = null;
      void this.runTurn(pending);
    }
  }

  private buildCallerContextBlock(): string | null {
    if (!this.profile) return null;
    const child = this.profile.children[0];
    if (!child) return null;
    const prog = this.programs[0];
    const parts = [
      `Parent name: ${this.profile.firstName}`,
      `Child name: ${child.firstName}${child.birthYear ? ` (born ${child.birthYear})` : ""}`,
    ];
    if (prog) {
      parts.push(
        `Program: ${prog.name}` +
          (prog.weekday ? `, ${prog.weekday}` : "") +
          (prog.seasonTime ? ` at ${prog.seasonTime}` : "")
      );
    }
    return parts.join(" · ");
  }

  private async runTurn(userText: string): Promise<void> {
    this.setState(DialogState.PROCESSING);
    const stopTurnTotal = startSpan(this.log, "turn_total");

    const intent = classify(userText, this.log);
    const model = modelForIntent(intent);

    this.history.push({ role: "user", content: userText });
    const ac = new AbortController();
    this.currentAc = ac;

    const onOpusToolUse = fillerBuffers
      ? () => {
          void this.playClip(fillerBuffers!, FILLER_TEXTS).catch((err: unknown) =>
            event(this.log, "error", { message: `filler play failed: ${err}` }, "warn")
          );
        }
      : undefined;

    try {
      let assistantText = "";
      let firstChunk = true;

      for await (const sentence of respond(
        model,
        this.systemPrompt,
        this.history,
        ac.signal,
        this.log,
        onOpusToolUse
      )) {
        if (ac.signal.aborted) break;
        if (firstChunk) { this.setState(DialogState.SPEAKING); firstChunk = false; }
        assistantText += (assistantText ? " " : "") + sentence;
        await this.speak(sentence, ac.signal);
      }

      // Hold SPEAKING until Telnyx confirms playback is done (mark echo).
      if (!ac.signal.aborted && assistantText) {
        const markName = `turn-end-${Date.now()}`;
        this.sink.sendMark(markName);
        await this.waitForMark(markName, ac.signal);
      }

      if (assistantText && !ac.signal.aborted) {
        this.history.push({ role: "assistant", content: assistantText });
      } else if (!ac.signal.aborted) {
        // Final catch: the turn produced no usable answer — distinct from a
        // grounded "I don't know" (which speaks normally and never trips this).
        event(this.log, "not_understood", {});
        await this.playClip(troubleBuffers, TROUBLE_TEXTS);
      }
    } catch (err: unknown) {
      if (!ac.signal.aborted) {
        event(this.log, "error", { message: `runTurn error: ${err}` }, "error");
        await this.playClip(troubleBuffers, TROUBLE_TEXTS);
      }
    } finally {
      stopTurnTotal();

      // Only touch shared state if this is still the active turn.
      // If a newer runTurn already started (interrupt() fired mid-turn and the
      // caller's next utterance dispatched before our finally ran), this.currentAc
      // will point to the new turn's controller — leave it alone.
      if (this.currentAc === ac) {
        this.currentAc = null;
        this.setState(DialogState.LISTENING);

        const pending = this.pendingUtterance;
        if (pending) {
          this.pendingUtterance = null;
          void this.runTurn(pending);
        }
      }
    }
  }

  private async playClip(buffers: Buffer[] | null, texts: readonly string[]): Promise<void> {
    if (!buffers) return;
    const idx = Math.floor(Math.random() * buffers.length);
    event(this.log, "clip_played", { text: texts[idx] });
    await this.sink.play(buffers[idx]);
  }

  private async speak(text: string, signal?: AbortSignal): Promise<void> {
    event(this.log, "bot_said", { text });
    const stopTtsTtfb = startSpan(this.log, "tts_ttfb");
    let first = true;
    for await (const chunk of synthesize(text, signal)) {
      if (signal?.aborted) return;
      if (first) {
        stopTtsTtfb();
        first = false;
      }
      await this.sink.play(chunk);
    }
  }

  /** Resolves when Telnyx echoes the mark (audio done) or the signal aborts. */
  private waitForMark(name: string, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal.aborted) { resolve(); return; }
      const onAbort = () => {
        this.pendingMarks.delete(name);
        resolve();
      };
      this.pendingMarks.set(name, () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Aborts in-flight work and sends a Telnyx clear frame to stop outbound audio. */
  private async interrupt(): Promise<void> {
    if (this.state !== DialogState.SPEAKING) return;
    event(this.log, "barge_in", {});
    this.setState(DialogState.INTERRUPTED);
    this.currentAc?.abort();
    await this.sink.interrupt();
    this.setState(DialogState.LISTENING);
  }
}

export class SessionRegistry {
  private readonly sessions = new Map<string, DialogSession>();

  add(session: DialogSession): void {
    this.sessions.set(session.callControlId, session);
  }

  get(callControlId: string): DialogSession | undefined {
    return this.sessions.get(callControlId);
  }

  remove(callControlId: string): DialogSession | undefined {
    const session = this.sessions.get(callControlId);
    this.sessions.delete(callControlId);
    return session;
  }
}

export const registry = new SessionRegistry();
