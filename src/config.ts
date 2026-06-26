/**
 * Single source of truth for all configuration. No other module reads process.env.
 * Loads .env from the project root.
 */

import { config as loadDotenv } from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, "../.env");
loadDotenv({ path: ENV_PATH });

// Codec fixed at the Telnyx connection level (G711U inbound, forwarded natively).
export const TELEPHONY_ENCODING = "PCMU"; // Telnyx codec name
export const DEEPGRAM_ENCODING = "mulaw"; // Deepgram's name for PCMU
export const SAMPLE_RATE_HZ = 8000;
export const CHANNELS = 1;
export const FRAME_MS = 20; // Telnyx media frames are 20 ms

function env(name: string, fallback = ""): string {
  return process.env[name] ?? fallback;
}

function parseLlmStub(v: string): "off" | "instant" | "barge-in" {
  if (v === "barge-in") return "barge-in";
  if (v === "true" || v === "instant") return "instant";
  return "off";
}

export interface Settings {
  // Secrets / deployment config from .env.
  deepgramApiKey: string;
  anthropicApiKey: string;
  elevenlabsApiKey: string;
  telnyxApiKey: string;
  publicBaseUrl: string;
  port: number;
  databaseUrl: string;

  // Model IDs.
  haikuModel: string;
  opusModel: string;
  deepgramModel: string;
  elevenlabsVoiceId: string;
  elevenlabsModel: string;
  // Vector DB embedding config
  embeddingModel: string;
  embeddingDim: number;

  // Conversation timing: adjust these to change how quickly the agent responds.
  /** How long Deepgram waits after the caller's last word before firing utterance_end (ms). */
  utteranceEndMs: number;
  /** How quickly Deepgram marks a phrase as final (ms). Lower = snappier; higher = less mid-sentence cutoff. */
  endpointingMs: number;
  /** Minimum interim-transcript word count before triggering barge-in. */
  bargeInWordThreshold: number;

  // LLM limits.
  /** Max tool-call iterations Opus may make per turn before erroring. */
  maxToolIterations: number;
  /** Max output tokens for Haiku turns. */
  haikuMaxTokens: number;
  /** Max output tokens for Opus turns. */
  opusMaxTokens: number;
  /** Max output tokens for the opening greeting. */
  greetingMaxTokens: number;

  // Vector search.
  /** Number of KB passages returned per search_knowledge_base call. */
  vectorTopK: number;

  // Observability (src/obs/logger.ts).
  logLevel: string;
  logDir: string;
  // Dev stubs. Skip expensive APIs during local testing.
  llmStub: "off" | "instant" | "barge-in";
}

const settingsData: Settings = {
  // From .env:
  deepgramApiKey: env("DEEPGRAM_API_KEY"),
  anthropicApiKey: env("ANTHROPIC_API_KEY"),
  elevenlabsApiKey: env("ELEVENLABS_API_KEY"),
  telnyxApiKey: env("TELNYX_API_KEY"),
  publicBaseUrl: env("PUBLIC_BASE_URL"),
  port: parseInt(env("PORT", "8080"), 10),
  databaseUrl: env("DATABASE_URL"),
  elevenlabsVoiceId: env("ELEVENLABS_VOICE_ID"),
  logLevel: env("LOG_LEVEL", "info"),
  logDir: env("LOG_DIR", path.resolve(__dirname, "../logs")),
  llmStub: parseLlmStub(env("LLM_STUB", "off")),

  // Hardcoded
  haikuModel: "claude-haiku-4-5",
  opusModel: "claude-opus-4-8",
  deepgramModel: "nova-3",
  elevenlabsModel: "eleven_flash_v2_5",
  embeddingModel: "Xenova/all-MiniLM-L6-v2",
  embeddingDim: 384,

  // Conversation timing:
  utteranceEndMs: 1000,
  endpointingMs: 300,
  bargeInWordThreshold: 2,

  // LLM limits:
  maxToolIterations: 5,
  haikuMaxTokens: 256,
  opusMaxTokens: 1024,
  greetingMaxTokens: 128,

  // Vector search:
  vectorTopK: 4,
};

const REQUIRED_KEYS: (keyof Settings)[] = [
  "deepgramApiKey",
  "anthropicApiKey",
  "elevenlabsApiKey",
  "telnyxApiKey",
  "databaseUrl",
  "publicBaseUrl",
  "elevenlabsVoiceId",
];

export const settings = {
  ...settingsData,

  telnyxApiBase: "https://api.telnyx.com/v2",

  /** wss:// URL Telnyx forks call media to — derived from PUBLIC_BASE_URL so
   * the ingress host has a single source of truth. */
  get streamWsUrl(): string {
    const base = settingsData.publicBaseUrl
      .replace("https://", "wss://")
      .replace("http://", "ws://")
      .replace(/\/$/, "");
    return `${base}/media`;
  },

  /** Fail fast at startup if anything essential is missing. Called from app
   * startup; NOT at import, so tests and tooling can import freely. */
  require(): Settings {
    const missing = REQUIRED_KEYS.filter((key) => !settingsData[key]);
    if (missing.length > 0) {
      throw new Error(
        `Missing required configuration: ${missing.join(", ")}. Set them in ${ENV_PATH}.`
      );
    }
    return settingsData;
  },
};
