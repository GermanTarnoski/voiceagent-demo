/**
 * One pino multistream, three destinations:
 *   terminal            — compact one-liner firehose (pino-pretty)
 *   logs/traces/        — raw JSONL per call
 *   logs/conversations/ — human-readable transcript (conversation-category events only)
 */

import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import pino from "pino";
import pretty from "pino-pretty";
import { settings } from "../config.js";

const EVENT_CATEGORIES: Record<string, string> = {
  caller_said: "conversation",
  bot_said: "conversation",
  clip_played: "conversation",
  state_changed: "state",
  not_understood: "state",
  barge_in: "state",
  call_started: "lifecycle",
  call_ended: "lifecycle",
  caller_recognized: "lifecycle",
  route_decided: "tool",
  tool_use: "tool",
  tool_result: "tool",
  escalated: "tool",
  db_query_end: "timing",
  kb_query_end: "timing",
  llm_ttft: "timing",
  tts_ttfb: "timing",
  turn_total: "timing",
  error: "error",
};

export interface CallLogger {
  readonly logger: pino.Logger;
  readonly ccid: string;
  /** Updated by session.ts's setState() choke point; stamped onto every event. */
  state: string;
}

const RESERVED_KEYS = new Set([
  "level",
  "time",
  "pid",
  "hostname",
  "ccid",
  "cat",
  "event",
  "state",
  "msg",
]);

function formatExtras(log: Record<string, unknown>): string {
  return Object.entries(log)
    .filter(([key]) => !RESERVED_KEYS.has(key))
    .map(([key, value]) => `${key}=${typeof value === "string" ? JSON.stringify(value) : value}`)
    .join(" ");
}

/** Compact one-liner: `HH:MM:ss.mmm  STATE  event  key=val …`. */
function messageFormat(log: Record<string, unknown>): string {
  const time = new Date(log.time as number).toTimeString().slice(0, 8) +
    "." +
    String((log.time as number) % 1000).padStart(3, "0");
  const state = String(log.state ?? "").padEnd(7);
  const evt = String(log.event ?? "").padEnd(15);
  const extras = formatExtras(log);
  return `${time}  ${state}  ${evt}  ${extras}`.trimEnd();
}

function timestampForFilename(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

/** Filters the trace stream to a human-readable conversation log. */
class ConversationFileStream extends Writable {
  private readonly file: fs.WriteStream;
  private readonly callMeta: Record<string, unknown>;
  private readonly startedAt = Date.now();
  private headerWritten = false;
  private turns = 0;

  constructor(filePath: string, callMeta: Record<string, unknown>) {
    super();
    this.file = fs.createWriteStream(filePath);
    this.callMeta = { ...callMeta };
  }

  override _write(chunk: Buffer | string, _enc: string, callback: (err?: Error | null) => void): void {
    for (const line of chunk.toString().split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        this.handle(JSON.parse(trimmed));
      } catch {
        // ignore malformed lines
      }
    }
    callback();
  }

  private handle(rec: Record<string, unknown>): void {
    if (rec.event === "caller_recognized") {
      this.callMeta.recognized = rec.name;
      return;
    }
    if (rec.event === "call_ended") {
      this.writeFooter();
      return;
    }
    if (rec.cat !== "conversation") return;

    if (!this.headerWritten) this.writeHeader();
    const time = new Date(rec.time as number).toTimeString().slice(0, 8);
    const who = rec.event === "caller_said" ? "Caller" : "Bot";
    if (rec.event === "bot_said" || rec.event === "clip_played") this.turns++;
    const label = rec.event === "clip_played" ? "Bot [clip]" : who;
    this.file.write(`[${time}]  ${label}:  ${rec.text as string}\n`);
  }

  private writeHeader(): void {
    const now = new Date(this.startedAt);
    const date = now.toLocaleString("en-CA", { hour12: false });
    const recognized = this.callMeta.recognized ? `, recognized: ${this.callMeta.recognized}` : "";
    const from = (this.callMeta.from as string) || "unknown";
    this.file.write(`[Company] call — ${date}  (${from}${recognized})\n`);
    this.headerWritten = true;
  }

  private writeFooter(): void {
    const seconds = Math.round((Date.now() - this.startedAt) / 1000);
    this.file.write(`— call ended (${seconds}s, ${this.turns} turns) —\n`);
    this.file.end();
  }
}

export function createCallLogger(ccid: string, callMeta: Record<string, unknown> = {}): CallLogger {
  const tracesDir = path.join(settings.logDir, "traces");
  const conversationsDir = path.join(settings.logDir, "conversations");
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });

  const stamp = timestampForFilename(new Date());
  const traceStream = fs.createWriteStream(path.join(tracesDir, `${stamp}_${ccid}.jsonl`));
  const conversationStream = new ConversationFileStream(
    path.join(conversationsDir, `${stamp}_${ccid}.log`),
    callMeta
  );
  const terminalStream = pretty({
    colorize: true,
    messageFormat: (log) => messageFormat(log as Record<string, unknown>),
    ignore: "pid,hostname,cat,event,state,ccid",
  });

  const logger = pino(
    { level: settings.logLevel, base: { ccid } },
    pino.multistream([
      { stream: terminalStream, level: settings.logLevel as pino.Level },
      { stream: traceStream, level: settings.logLevel as pino.Level },
      { stream: conversationStream, level: settings.logLevel as pino.Level },
    ])
  );

  return { logger, ccid, state: "IDLE" };
}

/** Stamps cat, event, and the call's current state on every emission. */
export function event(
  log: CallLogger,
  name: string,
  payload: Record<string, unknown> = {},
  level: pino.Level = name === "error" ? "error" : "info"
): void {
  const cat = EVENT_CATEGORIES[name] ?? "misc";
  log.logger[level]({ cat, event: name, state: log.state, ...payload });
}

/** Starts a `performance.now()` span; `stop(extra?)` emits `name` with `ms`
 * (merging `extra`, e.g. `rows`/`resultCount`). Monotonic clock, never
 * wall-time. */
export function startSpan(log: CallLogger, name: string): (extra?: Record<string, unknown>) => void {
  const start = performance.now();
  return (extra: Record<string, unknown> = {}) => {
    const ms = Math.round(performance.now() - start);
    event(log, name, { ms, ...extra });
  };
}

/** Base logger for non-call-scoped messages (startup, webhook errors). */
export const baseLogger = pino(
  { level: settings.logLevel },
  pretty({
    colorize: true,
    messageFormat: (log) => messageFormat(log as Record<string, unknown>),
    ignore: "pid,hostname,cat,event,state",
  })
);
