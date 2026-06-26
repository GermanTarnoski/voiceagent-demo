/**
 * `output_format: "ulaw_8000"` produces byte-for-byte PCMU 8 kHz — the exact format
 * Telnyx plays back without transcoding.
 * The AbortSignal threads through so barge-in cancels the in-flight HTTP request.
 */

import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import { settings } from "../config.js";

let _eleven: ElevenLabsClient | null = null;
function client(): ElevenLabsClient {
  _eleven ??= new ElevenLabsClient({ apiKey: settings.elevenlabsApiKey });
  return _eleven;
}

/** Called per sentence so first audio starts before the full reply is generated. */
export async function* synthesize(text: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const stream = await client().textToSpeech.convert(
    settings.elevenlabsVoiceId,
    {
      text,
      modelId: settings.elevenlabsModel,
      outputFormat: "ulaw_8000",
    },
    signal ? { abortSignal: signal } : undefined
  );

  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    if (signal?.aborted) return;
    yield Buffer.from(chunk);
  }
}
