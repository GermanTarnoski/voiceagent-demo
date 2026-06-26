/**
 * Haiku turns are buffered (not streamed) so escalation is detected before any audio plays.
 * Opus streams sentence-by-sentence; tool inputs come from finalMessage() after the stream ends
 * (stream events only tell us whether a tool call happened, not what its inputs are).
 */

import Anthropic from "@anthropic-ai/sdk";
import { settings } from "../config.js";
import { HAIKU_TOOL_SCHEMAS, OPUS_TOOL_SCHEMAS, dispatch } from "./tools.js";
import { GROUNDING_REMINDER, HAIKU_TURN_PROMPT } from "./prompts.js";
import { event as logEvent, startSpan, type CallLogger } from "../obs/logger.js";


// Guards against a model loop of tool calls with no final answer; bails to the trouble clip.

let _client: Anthropic | null = null;
/** Singleton: one Anthropic client per process. */
export function client(): Anthropic {
  _client ??= new Anthropic({ apiKey: settings.anthropicApiKey });
  return _client;
}

export function extractText(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((b) => b.type === "text")
    .map((b) => (b as Anthropic.TextBlock).text)
    .join("");
}

/** Marks the system prompt for Anthropic prompt caching. Saves input tokens on turns 2+ (5-min TTL). */
function cachedSystem(text: string): Anthropic.TextBlockParam[] {
  return [{ type: "text", text, cache_control: { type: "ephemeral" } }];
}

/** Yields complete sentences from buf+newText; the Generator return value is the leftover partial tail. */
function* flushSentences(buf: string, newText: string): Generator<string, string, void> {
  buf += newText;
  const sentenceEnd = /[.!?]+(?:\s|$)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = sentenceEnd.exec(buf)) !== null) {
    const end = match.index + match[0].length;
    const sentence = buf.slice(lastIdx, end).trim();
    if (sentence) yield sentence;
    lastIdx = end;
  }
  return buf.slice(lastIdx);
}

const ESCALATE = Symbol("ESCALATE");

/** Buffered (not streamed) so escalation is caught before any text reaches TTS.
 * Returns ESCALATE if the model calls escalate_to_opus, otherwise the text reply. */
async function runHaikuTurn(
  system: string,
  history: Anthropic.MessageParam[],
  signal: AbortSignal,
  log: CallLogger
): Promise<symbol | string> {
  const msg = await client().messages.create(
    {
      model: settings.haikuModel,
      max_tokens: settings.haikuMaxTokens,
      system: cachedSystem(`${system}\n\n${HAIKU_TURN_PROMPT}`),
      messages: history,
      tools: HAIKU_TOOL_SCHEMAS,
    },
    { signal }
  );

  const escalation = msg.content.find(
    (b) => b.type === "tool_use" && b.name === "escalate_to_opus"
  ) as Anthropic.ToolUseBlock | undefined;
  if (escalation) {
    const reason = (escalation.input as Record<string, string>).reason ?? "no reason given";
    logEvent(log, "escalated", { from: "haiku", to: "opus", reason });
    return ESCALATE;
  }

  return extractText(msg.content);
}

/**
 * Full Opus tool-use loop, one stream per iteration.
 * Tool inputs come from finalMessage() after the stream ends, not from stream events.
 */
async function* runOpusTurn(
  system: string,
  history: Anthropic.MessageParam[],
  signal: AbortSignal,
  log: CallLogger,
  turnStart: number,
  onFirstToolUse?: () => void
): AsyncGenerator<string> {
  const opusCachedSystem = cachedSystem(`${system}\n\n${GROUNDING_REMINDER}`);
  let ttftRecorded = false;
  let toolUseFired = false;
  const emitLlmTtft = () => {
    logEvent(log, "llm_ttft", { ms: Math.round(performance.now() - turnStart) });
  };
  function* yieldSentence(sentence: string): Generator<string> {
    if (!ttftRecorded) { ttftRecorded = true; emitLlmTtft(); }
    yield sentence;
  }

  for (let iteration = 0; ; iteration++) {
    if (iteration >= settings.maxToolIterations) {
      throw new Error(`runOpusTurn: exceeded ${settings.maxToolIterations} tool-use iterations`);
    }

    let hasToolUse = false;
    let sentenceBuf = "";

    // On the first iteration we buffer rather than stream text deltas. If a
    // tool_use block follows, the buffer is discarded. The filler clip already
    // covers that gap and the model's pre-tool preamble is never useful. If no
    // tool_use follows (Opus answers directly), the buffer is flushed as normal
    // sentence output.
    //
    // On subsequent iterations (after tool results) text is yielded eagerly:
    // inter-tool text can carry real conversational value (e.g. reporting that
    // a day has no programs and asking the caller what to do next).
    const bufferFirstIteration = iteration === 0;
    let firstIterBuf = "";

    const stream = client().messages.stream(
      {
        model: settings.opusModel,
        max_tokens: settings.opusMaxTokens,
        system: opusCachedSystem,
        messages: history,
        tools: OPUS_TOOL_SCHEMAS,
      },
      { signal }
    );

    for await (const event of stream) {
      if (signal.aborted) return;

      if (event.type === "content_block_start") {
        if (event.content_block.type === "tool_use") {
          hasToolUse = true;
          // firstIterBuf is discarded. Pre-tool preamble, clip handled it.
          if (!toolUseFired) {
            toolUseFired = true;
            onFirstToolUse?.();
          }
        }
      } else if (
        event.type === "content_block_delta" &&
        event.delta.type === "text_delta" &&
        !hasToolUse
      ) {
        if (bufferFirstIteration) {
          firstIterBuf += event.delta.text;
        } else {
          // Eagerly yield sentences for iterations after the first.
          const gen = flushSentences(sentenceBuf, event.delta.text);
          let result = gen.next();
          while (!result.done) {
            yield* yieldSentence(result.value);
            result = gen.next();
          }
          sentenceBuf = result.value;
        }
      }
    }

    if (hasToolUse) {
      // finalMessage() has the complete content array with tool_use inputs.
      const finalMsg = await stream.finalMessage();
      history.push({ role: "assistant", content: finalMsg.content });

      const toolUseBlocks = finalMsg.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use"
      );
      // Independent lookups are run concurrently.
      const results = await Promise.all(
        toolUseBlocks.map((block) => {
          logEvent(log, "tool_use", { name: block.name, input: block.input });
          const spanName = block.name === "search_knowledge_base" ? "kb_query" : "db_query";
          const stop = startSpan(log, `${spanName}_end`);
          return dispatch(block.name, block.input as Record<string, any>).then((result) => {
            stop({ resultCount: Array.isArray(result) ? result.length : undefined });
            logEvent(log, "tool_result", { name: block.name, result });
            return result;
          });
        })
      );
      const toolResults: Anthropic.ToolResultBlockParam[] = toolUseBlocks.map((block, i) => ({
        type: "tool_result",
        tool_use_id: block.id,
        content: JSON.stringify(results[i]),
      }));
      // Tool results go in a user-role message for strict API ordering.
      history.push({ role: "user", content: toolResults });
      continue;
    }

    // No tool use. This is the final answer. Flush and done.
    if (bufferFirstIteration) {
      const gen = flushSentences("", firstIterBuf);
      let result = gen.next();
      while (!result.done) {
        yield* yieldSentence(result.value);
        result = gen.next();
      }
      const tail = result.value;
      if (tail.trim()) yield* yieldSentence(tail.trim());
    } else {
      if (sentenceBuf.trim()) yield* yieldSentence(sentenceBuf.trim());
    }
    await stream.finalMessage(); // surface any stream-level errors
    return;
  }
}

/** Yields spoken sentences for one turn. Haiku escalation to Opus is transparent.
 * onOpusToolUse fires on the first Opus tool call. This is intended for filler clip playback. */
export async function* respond(
  model: string,
  system: string,
  history: Anthropic.MessageParam[],
  signal: AbortSignal,
  log: CallLogger,
  onOpusToolUse?: () => void
): AsyncGenerator<string> {
  // This is intended for testing; to choose between regular conversations, or conversations with no LLM, with no LLM but with barge-in.
  if (settings.llmStub === "instant") {
    yield "This is a stub response.";
    return;
  }

  if (settings.llmStub === "barge-in") {
    const stubSentences = [
      "Thanks for calling [Company]!",
      "We offer programs for kids of all ages.",
      "Our summer camps run from June through August and registration is open.",
      "Feel free to ask me anything about our programs, schedules, or pricing.",
    ];
    for (const sentence of stubSentences) {
      if (signal.aborted) return;
      yield sentence;
      await new Promise((r) => setTimeout(r, 1500));
    }
    return;
  }

  const turnStart = performance.now();

  if (model === settings.haikuModel) {
    const result = await runHaikuTurn(system, history, signal, log);
    if (result === ESCALATE) {
      yield* runOpusTurn(system, history, signal, log, turnStart, onOpusToolUse);
      return;
    }
    if (result) {
      logEvent(log, "llm_ttft", { ms: Math.round(performance.now() - turnStart) });
      yield result as string;
    }
    return;
  }

  yield* runOpusTurn(system, history, signal, log, turnStart, onOpusToolUse);
}
