/**
 * Tool gating:
 *   Haiku  → escalate_to_opus only (no fact tools → cannot fabricate)
 *   Opus   → search_programs + search_knowledge_base
 */

import Anthropic from "@anthropic-ai/sdk";
import { settings } from "../config.js";
import * as programs from "../knowledge/programs.js";
import * as vectorstore from "../knowledge/vectorstore.js";

export const HAIKU_TOOL_SCHEMAS: Anthropic.Tool[] = [
  {
    name: "escalate_to_opus",
    description:
      "Call this whenever the caller asks about programs, schedules, prices, " +
      "locations, policies, or anything factual you cannot answer from the " +
      "family context provided. Do not answer factual questions yourself.",
    input_schema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Why escalation is needed (for logs)." },
      },
      required: [],
    },
  },
];

export const OPUS_TOOL_SCHEMAS: Anthropic.Tool[] = [
  {
    name: "search_programs",
    description:
      "Search [Company] programs/classes and their day/time/price. Filter " +
      "by child year of birth, day of week, or time of day. Use for all " +
      "schedule, program, and pricing questions.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Optional short keyword (e.g. 'training', 'camp'). Do not pass " +
            "program names, times, or age ranges — use the structured filters for those.",
        },
        year_of_birth: { type: "integer", description: "Child's year of birth for age grouping." },
        day_of_week: { type: "string", description: "e.g. 'Saturday'." },
        time_of_day: { type: "string", description: "e.g. '9:00 AM', '10:00 AM', '11:00 AM'." },
      },
      required: [],
    },
  },
  {
    name: "search_knowledge_base",
    description:
      "Semantic search over [Company] policies, website content, and program " +
      "descriptions (what each program type involves, session format, refunds, " +
      "cancellation, weather, locations, what to bring, ages, cost). " +
      "Use for FAQ, policy, and program content questions. Returns source passages to quote from.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The caller's question." },
      },
      required: ["query"],
    },
  },
];

/** Always returns a JSON-serializable non-empty object — never null or []. */
export async function dispatch(name: string, toolInput: Record<string, any>): Promise<unknown> {
  switch (name) {
    case "search_programs":
      return programs.searchPrograms({
        query: toolInput.query ?? null,
        yearOfBirth: toolInput.year_of_birth ?? null,
        dayOfWeek: toolInput.day_of_week ?? null,
        timeOfDay: toolInput.time_of_day ?? null,
      });
    case "search_knowledge_base":
      return vectorstore.search(toolInput.query, settings.vectorTopK);
    default:
      throw new Error(`Unknown tool dispatched to Opus: ${name}`);
  }
}
