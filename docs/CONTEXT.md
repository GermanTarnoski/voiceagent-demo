This document is important to maintain a common vocabulary to talk with both other developers and AI assistants.

# [Company] Voice Agent

An inbound phone agent for a youth soccer program: it recognizes a calling family,
holds a low-latency spoken conversation, and answers program/schedule/policy questions
grounded only in real data. This glossary fixes the language used across the codebase.

## Language

### Call & conversation

**Turn**:
One complete exchange. The caller's finished utterance and the agent's spoken reply to it.
_Avoid_: round, exchange, message.

**Utterance**:
A single continuous stretch of caller speech, ended when the caller stops talking
(detected via finalized transcript + end-of-speech). One utterance drives one turn.

**Barge-in**:
The caller speaking while the agent is talking, which stops the agent's playback so the
caller takes over. Only happens while the agent is speaking.
_Avoid_: interruption (ambiguous), cut-in.

**Filler**:
A short pre-generated spoken phrase ("Let me check that for you") played while a tool
lookup is in flight, to keep the line from going silent.
_Avoid_: hold message, filler word.

**Reprompt**:
The agent asking the caller to restate an utterance it could not act on at all. Played
as a pre-generated "trouble" clip ("Sorry, could you say that again?"). The final catch
when a turn yields no usable answer. Distinct from a grounded **"I don't know"**, which
means the agent understood the request but the source had no fact for it; that is a
normal spoken answer, never a Reprompt.
_Avoid_: error message, fallback (too generic).

### People

**Caller**:
The person on the phone. Always a **Parent**. Identified by inbound phone number.

**Parent**:
A family member who can be on the call: the account holder with a phone and email.
In bookings, the parent is who *booked* a program.
_Avoid_: customer, account, user.

**Child**:
A player enrolled in programs, identified by date of birth. A parent has one or more.
_Avoid_: player, kid, student.

**Family**:
A parent together with their children and that parent's bookings. The unit a caller is
**Recognized** as.

**Recognition**:
Matching the inbound phone number to a Parent and loading their Family (children +
enrolled programs) before the agent speaks, so the greeting can be personalized.
_Avoid_: lookup, identification.

### Programs

**Program**:
A specific scheduled soccer offering. A name, price, weekday, season time, start date,
and an eligible date-of-birth window. The concrete thing a child is enrolled in.
_Avoid_: class, course, session.

**Schedule**:
A program's day and time, answered from the program record's `weekday` + `start_time`,
**not** from a separate per-session schedule table.

### Knowledge & truth

**Grounding**:
Stating a fact only because a queried source (the program/family database, or the
knowledge base) returned it. Every factual claim must be grounded.

**Fabrication/Hallucination**:
Stating any program name, price, schedule, policy, or family detail not present in a
queried source. The agent says it doesn't know instead.

**Knowledge Base**:
The vector-searched corpus of policies and website content (refunds, cancellation,
weather, locations, ages). The source for policy/FAQ answers, distinct from the
program/family database.
_Avoid_: KB (fine in code/comments), docs.

**Intent**:
The category of a caller utterance that selects which model answers it: greeting /
general chat (fast model) versus program-or-policy question (reasoning model).

**Escalation**:
Handing a turn the fast model can't ground over to the reasoning model with full data
tools, after the fast model signals it lacks the facts.