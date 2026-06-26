/**
 * One-time clip generation. Run with `npm run gen-fillers` before starting the agent.
 * Re-run whenever ELEVENLABS_VOICE_ID or settings.elevenlabsModel changes.
 */

import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import { mkdirSync, writeFileSync } from "node:fs";
import { settings } from "../config.js";
import {
  CLIPS_DIR,
  clipPath,
  FILLER_TEXTS,
  GREETING_FALLBACK_TEXTS,
  TROUBLE_TEXTS,
  STT_FAILED_TEXTS,
} from "./fillerStore.js";

const CLIP_SETS: Record<string, readonly string[]> = {
  filler: FILLER_TEXTS,
  greeting_fallback: GREETING_FALLBACK_TEXTS,
  trouble: TROUBLE_TEXTS,
  stt_failed: STT_FAILED_TEXTS,
};

async function main(): Promise<void> {
  const eleven = new ElevenLabsClient({ apiKey: settings.elevenlabsApiKey });
  mkdirSync(CLIPS_DIR, { recursive: true });

  for (const [prefix, texts] of Object.entries(CLIP_SETS)) {
    for (let i = 0; i < texts.length; i++) {
      const text = texts[i];
      process.stdout.write(`Generating ${prefix} ${i}: "${text}"... `);

      const stream = await eleven.textToSpeech.convert(settings.elevenlabsVoiceId, {
        text,
        modelId: settings.elevenlabsModel,
        outputFormat: "ulaw_8000",
      });

      const chunks: Buffer[] = [];
      for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
        chunks.push(Buffer.from(chunk));
      }

      writeFileSync(clipPath(prefix, i), Buffer.concat(chunks));
      console.log(`saved (${chunks.reduce((n, c) => n + c.length, 0)} bytes)`);
    }
  }

  const total = Object.values(CLIP_SETS).reduce((n, texts) => n + texts.length, 0);
  console.log(`Done — ${total} clips in fillers/`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
