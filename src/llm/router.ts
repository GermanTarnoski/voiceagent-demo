/**
 * Routing policy:
 *   greeting / general chat  → Haiku
 *   program / class / FAQ    → Opus
 *   ambiguous / question     → Opus (Opus-biased by default)
 */

import { settings } from "../config.js";
import { event, type CallLogger } from "../obs/logger.js";

export enum Intent {
  GREETING = "greeting",
  GENERAL = "general",
  PROGRAM = "program",
  FAQ = "faq",
}

const HAIKU_INTENTS = new Set([Intent.GREETING, Intent.GENERAL]);

export function modelForIntent(intent: Intent): string {
  return HAIKU_INTENTS.has(intent) ? settings.haikuModel : settings.opusModel;
}

// Convention: \b required at start; \b at end is optional when suffix-matching is intentional
// (e.g. \bbook matches "booking", \bmiss matches "missing").
const FAQ_PATTERN =
  /\brefund\b|\bmoney.?back\b|\bcancel\b|\bweather\b|\brain\b|\bsnow\b|\blocation\b|\bwhere\b|\baddress\b|\bbring\b|\bwear\b|\buniform\b|\bpolicy\b|\bguarantee\b|\bmake.?up\b|\bmiss/i;

const PROGRAM_PATTERN =
  /\bprogram\b|\bclass\b|\btraining\b|\bgame.?day\b|\bhouse.?league\b|\bcamp\b|\bschedule\b|\btime\b|\bwhen\b|\bday\b|\bprice\b|\bcost\b|\bhow.?much\b|\bage\b|\bsign.?up\b|\benroll\b|\bregister\b|\bbook/i;

const GREETING_PATTERN =
  /^(hi|hello|hey|good\s+(morning|afternoon|evening)|thanks|thank\s+you|bye|goodbye|how\s+are\s+you)\b/i;

// Checked after FAQ/PROGRAM — social openers on factual questions ("Sorry, what time does class start?")
// must already be routed to Opus before reaching here.
const SOCIAL_PATTERN =
  /^(sorry|i'?m sorry|excuse me|never\s?mind|no worries|don'?t worry|forget (it|that)|go on|please (go on|continue)|that'?s (all|fine|okay|alright|great|perfect|enough)|i appreciate|sounds (good|great|perfect))\b/i;

const QUESTION_SHAPE = /\?$|^(who|what|when|where|why|how)\b/i;

const FAREWELL_PATTERN =
  /\b(goodbye|bye|thank\s+you|that'?s\s+(all|enough)|have\s+a\s+(great|good|nice)\s+day)\b/i;

/** Classify a caller utterance into an Intent (zero added latency — keyword only).
 * Emits a `route_decided` event with the chosen intent/model/reason. */
export function classify(userText: string, log: CallLogger): Intent {
  const text = userText.trim();

  const decide = (intent: Intent, reason: string): Intent => {
    event(log, "route_decided", { intent, model: modelForIntent(intent), reason });
    return intent;
  };

  if (FAQ_PATTERN.test(text)) return decide(Intent.FAQ, "keyword:faq");
  if (PROGRAM_PATTERN.test(text)) return decide(Intent.PROGRAM, "keyword:program");
  if (GREETING_PATTERN.test(text) && text.split(/\s+/).length <= 6) {
    return decide(Intent.GREETING, "keyword:greeting");
  }

  if (SOCIAL_PATTERN.test(text)) {
    return decide(Intent.GENERAL, "keyword:social");
  }

  if (FAREWELL_PATTERN.test(text) && !QUESTION_SHAPE.test(text)) {
    return decide(Intent.GENERAL, "keyword:farewell");
  }

  if (text.split(/\s+/).length <= 5 && !QUESTION_SHAPE.test(text)) {
    return decide(Intent.GENERAL, "short:general");
  }

  return decide(Intent.FAQ, "default:opus-bias");
}
