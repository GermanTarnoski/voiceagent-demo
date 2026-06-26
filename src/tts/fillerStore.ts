/**
 * Pre-recorded clips played at runtime — no ElevenLabs API call at playback time.
 *
 * If clips haven't been generated yet (`npm run gen-fillers`), buffers are null and playback
 * is skipped. On-demand synthesis would race the main response on the shared audio sink.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CLIPS_DIR = path.resolve(__dirname, "../../fillers");

/** Played on first tool_use per turn, while a result is in flight. */
export const FILLER_TEXTS = [
  "Let me check that for you.",
  "One moment, please.",
  "Sure, let me look that up.",
  "Just a second.",
];

/** Played to open the call when the Haiku-generated greeting is unavailable
 * (empty response or an API error). */
export const GREETING_FALLBACK_TEXTS = [
  "Welcome to [Company]! How can I help you today?",
  "Hi there, thanks for calling [Company] — how can I help?",
  "Hello! Thanks for calling [Company]. What can I do for you today?",
];

/** Played when a turn fails (e.g. a tool/database error) so the caller is
 * never left in silence. */
export const TROUBLE_TEXTS = [
  "Sorry, I had some trouble with that — could you say that again?",
  "I'm sorry, something went wrong on my end. Could you repeat that?",
  "Apologies, I didn't quite catch that. Could you try asking again?",
];

/** Played when STT permanently fails — distinct from trouble (which asks the
 * caller to repeat; here we can't hear them at all). */
export const STT_FAILED_TEXTS = [
  "I'm sorry, I'm having trouble hearing you. Could you try calling back? Goodbye!",
  "Apologies — I can't hear you right now. Please try calling again. Goodbye!",
];

export function clipPath(prefix: string, i: number): string {
  return path.join(CLIPS_DIR, `${prefix}_${i}.ulaw`);
}

function loadClips(prefix: string, texts: readonly string[]): Buffer[] | null {
  try {
    return texts.map((_, i) => readFileSync(clipPath(prefix, i)));
  } catch {
    console.warn(
      `[clips] Pre-generated "${prefix}" clips not found in fillers/ — ` +
        "run `npm run gen-fillers`. Playback for this set will be skipped."
    );
    return null;
  }
}

export const fillerBuffers = loadClips("filler", FILLER_TEXTS);
export const greetingFallbackBuffers = loadClips("greeting_fallback", GREETING_FALLBACK_TEXTS);
export const troubleBuffers = loadClips("trouble", TROUBLE_TEXTS);
export const sttFailedBuffers = loadClips("stt_failed", STT_FAILED_TEXTS);
