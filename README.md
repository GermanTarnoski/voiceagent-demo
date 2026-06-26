# AI-Powered Voice Support Agent

A real-time inbound voice agent built for a youth soccer program. A parent calls a phone number; the agent picks up, recognizes the family by their phone number, and holds a spoken conversation, answering questions about programs, schedules, and policies using only data from the live database and knowledge base. It never guesses. If it doesn't have a fact, it says so and offers a follow-up email.

> **Note:** This codebase was built with a youth soccer program in mind. All data in `db/seed.sql` and the knowledge base files is fictional placeholder data derived from a simplified version of the original schemas. Replace it with real content before deploying. Contact email uses `admin@[company].com` as a placeholder throughout.

This repository is shared for portfolio purposes. All rights reserved.

---

## Stack

| Layer | Service | Notes |
|---|---|---|
| Telephony | Telnyx | Inbound-only; provides call control webhooks and the `/media` WebSocket for audio |
| STT | Deepgram Nova-3 | Streaming transcription; VAD events drive turn-end and barge-in detection |
| LLM (fast) | Claude Haiku | Greetings and general chat; given no fact tools so it cannot fabricate |
| LLM (reasoning) | Claude Opus | Program/schedule/FAQ turns; streams sentence-by-sentence for low first-audio latency |
| TTS | ElevenLabs | Converts text to mulaw 8 kHz audio; called per sentence so first audio plays before the full reply is ready |
| Transactional DB | PostgreSQL | Program catalog, family enrollment records, caller recognition |
| Vector DB | pgvector (PostgreSQL) | Semantic search over FAQ and website content; same Postgres instance |
| Embeddings | @huggingface/transformers | In-process Node; `Xenova/all-MiniLM-L6-v2` (384-dim); loaded once, shared by ingest and runtime |

---

## Features

- **Caller recognition**: matches the inbound phone number to a parent record and loads their children and enrolled programs to provide a custom greeting.
- **Two-model routing**: Haiku handles greetings and social chit-chat at low cost; Opus handles any question that requires facts (programs, schedules, prices, policies)
- **Grounded answers only**: every factual claim is preceded by a tool result; the system prompt forbids stating anything not in a tool response; empty DB/KB results return a structured "not found" message that forces the agent to say it doesn't know
- **Barge-in**: caller can interrupt the agent mid-sentence
- **Pre-recorded clips**: short audio files to cover tool latency, greeting failures, and incoherent turns without making an on-demand ElevenLabs request (see [Pre-recorded clips](#pre-recorded-clips))
- **Vector KB search**: semantic search over documentation (not SQL database) using pgvector cosine similarity
- **Structured SQL tool**: structured mechanisms to ensure the LLM can find the information it needs in the database without having to write SQL manually.
- **Prompt caching**: Anthropic prompt cache on the (large, static) system prompt; saves input tokens on every turn after the first
- **Per-call structured logging**: every call writes a machine-readable trace file and a human-readable conversation transcript to `logs/`

---

## How a call works

```
1. Parent dials the Telnyx number
2. Telnyx fires POST /webhooks  →  telephony/webhooks.ts
3. webhooks.ts calls Telnyx: answer the call, then start bidirectional media streaming
4. Telnyx opens WS /media  →  telephony/mediaStream.ts
5. 'start' frame arrives  →  DialogSession is created with the caller's number and an AudioSink
6. session.begin() fires (async):
     a. recognizeCaller(phone)  →  knowledge/families.ts  →  Postgres
        Matches inbound digits to a users row; loads children + enrolled programs
     b. buildSystemPrompt(callerContext)  →  llm/prompts.ts
        Injects recognized family details into the never-fabricate system prompt
     c. Haiku generates a greeting (no tools)
     d. speak(greetingText)  →  tts/elevenlabsClient.ts  →  AudioSink  →  Telnyx  →  Caller
7. State machine moves to LISTENING
8. 'media' frames arrive  →  session.feedAudio(mulaw)  →  stt/transcriber.ts
     CallTranscriber streams audio to Deepgram Nova-3
9. Deepgram fires STT events  →  session.onSttEvent(e)
     interim (≥ bargeInWordThreshold words while SPEAKING)  →  interrupt()
     final  →  accumulate into utteranceBuffer
     utterance_end  →  dispatchTurn(buffer)  →  runTurn(text)
10. runTurn(userText):
     a. classify(userText)  →  llm/router.ts  (keyword heuristic, zero latency)
        Intent → model choice (Haiku or Opus) + logging
     b. respond(model, system, history, signal, log)  →  llm/conversation.ts
        Haiku path: buffered; if escalate_to_opus fires, plays filler and re-runs on Opus
        Opus path:  tool-use loop; on first tool call plays filler clip; final text streams
          tool calls  →  llm/tools.ts dispatch()
            search_programs        →  knowledge/programs.ts  →  Postgres
            search_knowledge_base  →  knowledge/vectorstore.ts  →  pgvector
     c. Each sentence yielded  →  synthesize(sentence)  →  elevenlabsClient.ts  →  sink.play()
11. On turn completion: state moves to LISTENING; pending utterances run next
12. On hangup: 'stop' frame  →  session.close()  →  registry.remove()
```

---

## State machine

Each call runs an explicit `DialogState` enum. State transitions are logged, so the call trace shows the exact sequence of states for any given call.

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> GREETING : begin() called
    GREETING --> LISTENING : greeting audio sent
    LISTENING --> PROCESSING : utterance_end + buffer non-empty
    PROCESSING --> SPEAKING : first TTS audio chunk sent
    SPEAKING --> INTERRUPTED : barge-in (interim ≥ N words)
    INTERRUPTED --> LISTENING : clear frame sent to Telnyx
    SPEAKING --> LISTENING : reply fully sent
    PROCESSING --> PROCESSING : speech during processing\n(buffered as pendingUtterance)
```

**Key rules enforced by the state machine:**

- Barge-in only triggers from `SPEAKING`. Speech during `PROCESSING` (while the agent is thinking or waiting for a tool) is buffered and runs as the next turn instead of aborting the in-flight work.
- `runTurn` only starts from `LISTENING` — the states prevent a second turn from racing a first.
- Filler clip playback happens inside `PROCESSING`. The state stays `PROCESSING`, so the filler is not interruptible by barge-in. This is deliberate: a ~1s clip being cut off mid-word is a worse experience than the caller waiting an extra second.

---

## Model routing

The agent uses two models with distinct responsibilities.

```mermaid
flowchart TD
    A[Caller utterance] --> B{FAQ keywords?}
    B -->|refund · cancel · weather\nlocation · policy · bring · wear| C[FAQ → Opus]
    B -->|No| D{Program keywords?}
    D -->|program · schedule · price\nage · register · book · time| E[PROGRAM → Opus]
    D -->|No| F{Greeting pattern?\n≤ 6 words}
    F -->|hi · hello · thanks\ngood morning · bye| G[GREETING → Haiku]
    F -->|No| H{Social / farewell?}
    H -->|sorry · no worries\nsounds good · that's all| I[GENERAL → Haiku]
    H -->|No| J{Short and not a question?\n≤ 5 words}
    J -->|Yes| K[GENERAL → Haiku]
    J -->|No — ambiguous or question-shaped| L[Default → Opus]
```

**Haiku** handles greetings and short social exchanges. It is fast, but more prone to fabrications than Opus. Because of this, Haiku has **no fact tools**. Its only tool is `escalate_to_opus`. The worst-case outcome for a mis-routed turn is a bit of delay while the utterance is rerouted to Opus, while Haiku has no way to make up information.

**Opus** handles everything factual. It receives `search_programs` (SQL) and `search_knowledge_base` (vector). It streams its final answer sentence-by-sentence so the first audio chunk plays before the full reply is generated.

**`escalate_to_opus`** is Haiku's safety net. When Haiku calls it, the dialog loop intercepts the tool call *before any Haiku text reaches TTS*, plays a filler clip, and re-runs the original utterance on Opus. Only Opus's grounded answer is spoken.

```mermaid
flowchart LR
    A[Haiku turn] --> B{escalate_to_opus\ncalled?}
    B -->|No| C[Haiku text → TTS]
    B -->|Yes| D[Play filler clip]
    D --> E[Re-run utterance on Opus]
    E --> F[Opus answer → TTS]
```

Routing decisions are logged on every turn: `[ccid] route intent=PROGRAM model=opus reason=keyword:schedule`. Escalations are logged separately: `[ccid] escalate from=haiku to=opus`.

---

## Latency decisions

Every design decision below was made specifically to reduce the time between the caller finishing a sentence and hearing the agent speak. These decisions are also partly oriented to saving API costs.

| Decision | What it does | Where |
|---|---|---|
| **Pre-recorded filler clips** | "Let me check that for you" plays from a `.ulaw` file the moment a tool call starts, with no ElevenLabs API call at playback time. On-demand synthesis would add a network round-trip that could race or block the main response on the shared audio sink. | `src/tts/fillerStore.ts`, `npm run gen-fillers` |
| **Two-model routing** | Haiku is a faster model, so it is used for light conversation. It answers greetings in ~300–500 ms. Opus is slower but less prone to fabrication, and only runs when facts are needed, keeping the common "social" path fast. | `src/llm/router.ts` |
| **Sentence-by-sentence TTS** | `synthesize()` is called per sentence, not per full reply. Opus streams tokens; `flushSentences()` accumulates them until a `.!?` boundary, then yields a complete sentence to TTS. First audio starts playing before Opus finishes the answer. | `src/tts/elevenlabsClient.ts`, `src/llm/conversation.ts` |
| **Opus first-iteration buffering** | Opus's first iteration buffers text until it sees whether a tool call follows. If a tool call comes, the buffer is discarded (the filler already covers that gap); if not, it flushes as normal. Inter-tool iterations stream eagerly. | `src/llm/conversation.ts` |
| **In-process embeddings** | The embedding model loads once at startup and is reused for every query. Warm embedding calls run in ~10–50 ms. | `src/knowledge/vectorstore.ts` |
| **Prompt caching** | The system prompt is marked with `cache_control: ephemeral`. Anthropic caches it for 5 minutes, cutting input-token cost on turns 2+. | `src/llm/conversation.ts` |

---

## Pre-recorded clips

The agent uses three sets of pre-generated mulaw audio clips stored in `fillers/`. None of these make an ElevenLabs API call at runtime. They are loaded from disk at startup. See [Latency decisions](#latency-decisions) for why pre-recording matters.

| Set | Clips | When it plays |
|---|---|---|
| **Filler** | "Let me check that for you." · "One moment, please." · "Sure, let me look that up." · "Just a second." | As soon as a tool call (DB or KB lookup) starts, covering the round-trip while Claude waits for results. One clip is chosen at random per turn. |
| **Greeting fallback** | "Welcome to [Company]! How can I help you today?" | If Haiku's greeting generation fails (API error or empty response). Ensures the caller always hears something when the call connects. |
| **Trouble** | "Sorry, I had some trouble with that — could you say that again?" | When a turn produces no usable response, either because a tool or API error occurred, or because the utterance was incoherent and couldn't be acted on. |

**Generating clips**

```bash
npm run gen-fillers
```

Synthesizes all three sets using ElevenLabs and saves them to `fillers/` as `.ulaw` files. Run it once before starting the agent, and re-run it whenever you change `ELEVENLABS_VOICE_ID`, `elevenlabsModel`, or the clip texts.

**Editing clip texts**

The text for each set is defined in `src/tts/fillerStore.ts`:

```ts
export const FILLER_TEXTS = [ "Let me check that for you.", ... ];
export const GREETING_FALLBACK_TEXTS = [ "Welcome to [Company]! ...", ... ];
export const TROUBLE_TEXTS = [ "Sorry, I had some trouble ...", ... ];
```

Edit the arrays, then re-run `npm run gen-fillers`. The fillers directory is fully overwritten on each run.

---

## Tuning guide

All timing and size knobs live in `src/config.ts` under the `settingsData` block. Change the value there and restart the agent.

### The agent responds too fast, too slow, or cuts the caller off

Two settings in `src/config.ts` control when Deepgram decides the caller has finished speaking:

- **`endpointingMs`** (default `300`) — how quickly Deepgram marks a phrase as final after a brief pause. Lower = snappier responses; higher = more room for natural pauses mid-thought without the agent jumping in.
- **`utteranceEndMs`** (default `1000`) — the silence duration Deepgram waits before firing `utterance_end`, which is what actually triggers the agent's turn. If the agent consistently waits too long or too short after the caller stops, adjust this one.

These two knobs interact: `endpointingMs` affects how quickly individual phrases finalize, `utteranceEndMs` controls the silence threshold before the turn fires. A typical starting point for a more relaxed pace:

```ts
// src/config.ts
endpointingMs: 500,
utteranceEndMs: 1200,
```

### The agent doesn't respond to short barge-ins / triggers too easily

Adjust `bargeInWordThreshold` (default `2`). Barge-in fires when Deepgram's interim transcript reaches this many words. At `1`, very short phrases like "okay" or "stop" trigger it. At `2` (the default), a single word won't interrupt; the caller needs at least two words. This is a deliberate trade-off: a lower threshold makes barge-in more responsive to brief interruptions like "wait" or "stop", but at `1` the caller might interrupt the agent without meaning to every time they make a short acknowledgement.

```ts
// src/config.ts
bargeInWordThreshold: 1,  // more responsive to short interruptions
bargeInWordThreshold: 3,  // requires a longer phrase before interrupting
```

### The bot's answers are getting cut off

Raise `opusMaxTokens` (default `1024`) for factual answers, or `haikuMaxTokens` (default `256`) for greetings and chit-chat. These are hard ceilings on model output length. Raising them won't slow the agent down unless the model actually hits the limit.

```ts
// src/config.ts
opusMaxTokens: 1536,
```

### The bot's knowledge base answers are missing context

Raise `vectorTopK` (default `4`). This controls how many KB passages are retrieved per `search_knowledge_base` call. More passages give Claude more material to quote from, at the cost of slightly more input tokens and prompt processing time.

```ts
// src/config.ts
vectorTopK: 6,
```

### The bot loops on tool calls and throws an error

Lower `maxToolIterations` (default `5`) to surface runaway loops sooner, or raise it if you have a legitimate chain of tools that requires more steps.

```ts
// src/config.ts
maxToolIterations: 3,
```

### I want to change the agent's personality or ground rules

Edit `SYSTEM_PROMPT` in `src/llm/prompts.ts`. The prompt establishes tone, capabilities (for example, in this case, we are telling the agent it cannot send emails or make changes), the never-fabricate contract, and what to do when a tool returns nothing. Keep the grounding rules intact. Removing them is what causes hallucinations.

### I want to use different models

Change `haikuModel` and `opusModel` in `src/config.ts`.

```ts
// src/config.ts
haikuModel: "claude-haiku-4-5",
opusModel: "claude-opus-4-8",
```

### I want to change the voice

Set `ELEVENLABS_VOICE_ID` in `.env` to a different ElevenLabs voice ID. After changing it, re-run `npm run gen-fillers`. The filler clips are pre-generated with the configured voice and must be regenerated when the voice changes.

### I want to change what the filler, fallback, or trouble clips say

Edit the relevant text array in `src/tts/fillerStore.ts`, then re-run `npm run gen-fillers`. See [Pre-recorded clips](#pre-recorded-clips) for the full breakdown.

### I want to add a new tool (e.g. look up coach names)

1. Add a query function in `src/knowledge/` (follow the pattern in `programs.ts` — always return a structured result, never `null` or `[]`)
2. Add the tool schema to `OPUS_TOOL_SCHEMAS` in `src/llm/tools.ts`
3. Add a `case` to `dispatch()` in `src/llm/tools.ts` that calls your new function
4. The tool description is what Opus reads to decide when to call it — write it from the caller's perspective, not the implementation's

### I want to add more KB content

Add content to `data/faqs.md` or `data/website_content.md` (follow existing heading structure), then re-run `npm run ingest`. The ingest script deletes and replaces all chunks for each source file on every run. It is safe to run repeatedly.

---

## Database schema

`db/seed.sql` contains a simplified schema with only the tables and columns the agent queries. It is based on the schema this agent was built against. If you're adapting this to a different database, the code that builds all queries lives in `src/knowledge/families.ts` and `src/knowledge/programs.ts`. Those two files are the only place to change, and the queries are straightforward to adapt.

The agent reads three tables:

**`users`** — both parents and children in one table. Parents have `phone`; children have `dob` (date of birth) and/or `birth_year` (year of birth). Caller recognition strips non-digits from the inbound number and matches it against `phone`, then walks `program_bookings` to find children and programs.

**`programs`** — each row is one scheduled offering: `name`, `price`, `weekday`, `start_time`, `start_date`, `session_length`, and a date-of-birth eligibility window (`min_dob`/`max_dob`). Schedule questions are answered from `weekday` and `start_time` directly.

**`program_bookings`** — links a parent (`parent_id`) to a child (`user_id`) to a program (`program_id`). Active bookings have `status = 1`.

### Knowledge base structure

The KB is built from two markdown files: `data/faqs.md` (Q&A pairs under `##` headings) and `data/website_content.md` (general content in `##` sections).

**For FAQ chunks:** only the question text is used as the embedding vector; the full question + answer is stored as the chunk content. This matters for retrieval quality. When a caller asks something, their phrasing is semantically closer to the stored question than to the answer. Embedding on the question means the most relevant Q&A pairs surface first.

**For website content:** each `##` section becomes one chunk, with a one-sentence overlap from the previous chunk to avoid cutting context at section boundaries.

The chunking logic is in `src/ingest/buildVectorDb.ts`; the embedding and search code is in `src/knowledge/vectorstore.ts`. If your KB has a different structure (e.g. plain text, PDFs, a different heading scheme), `chunkMarkdown()` is the function to replace.

---

## Known limitations

**The intent classifier can mis-route unusual phrasing.** The classifier in `src/llm/router.ts` uses a fixed list of regex patterns. It's fast and adds zero latency to a turn, but it relies on the caller using words that appear in the keyword lists. An unusual question that doesn't match any keyword defaults to Opus, which is the safe side; the risk is unusual phrasing for a simple greeting being routed to Opus unnecessarily.

An alternative would be using a fast model to classify intent before routing; more accurate, but it adds a full model call before every turn and increases cost. The keyword approach was chosen to keep routing instant and cheap. The `escalate_to_opus` tool is the safety net for the more common failure direction: if a factual question slips through to Haiku, Haiku can hand it off before speaking rather than guessing.

**Filler clips are not interruptible.** The state machine stays in `PROCESSING` during filler playback, so barge-in doesn't fire while the filler plays. A caller who speaks over a ~1s clip will have their speech buffered and processed after the current turn finishes. Making fillers interruptible would require tighter coupling into the state machine.

**Speech during PROCESSING is queued, not answered immediately.** If the caller speaks while the agent is waiting for a tool result, that utterance is saved and runs after the current turn finishes. On a slow network or with a long tool round-trip, a caller could experience a brief overlap between their second utterance and the first reply.

---

## Setup and running

### Prerequisites

- Node.js 20+
- PostgreSQL with the `pgvector` extension (`CREATE EXTENSION vector`)
- API keys for Anthropic, Deepgram, ElevenLabs, and Telnyx
- A Telnyx inbound phone number pointed at this server's `/webhooks` endpoint
- nginx (or equivalent) terminating TLS and proxying to `127.0.0.1:8080`

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

Fill in `.env`:

```
ANTHROPIC_API_KEY=...
DEEPGRAM_API_KEY=...
ELEVENLABS_API_KEY=...
ELEVENLABS_VOICE_ID=...        # ElevenLabs voice ID for the agent
TELNYX_API_KEY=...
DATABASE_URL=postgresql://user:password@localhost:5432/your_db
PUBLIC_BASE_URL=https://your-domain.example.com   # used to derive the /media WebSocket URL
PORT=8080
```

### 3. Seed the database

```bash
psql -d your_db -f db/seed.sql
```

This creates the schema and inserts placeholder data. **Before testing caller recognition**, update the test family's phone number to match your test caller's number:

```sql
UPDATE users SET phone = '+1XXXXXXXXXX' WHERE user_id = 100000001;
```

### 4. Build the knowledge base

```bash
npm run ingest
```

Chunks `data/faqs.md` and `data/website_content.md`, embeds them, and upserts into `kb_chunks`. The first run downloads the ~90 MB ONNX embedding model. Subsequent runs take a few seconds. Replace the content of those two files with your actual FAQ and website copy before running.

### 5. Pre-generate filler clips

```bash
npm run gen-fillers
```

Synthesizes all pre-recorded clips using ElevenLabs and saves them to `fillers/`. The agent skips filler playback if this step hasn't been run, but the caller experience will be worse (silence during tool lookups). Re-run whenever you change `ELEVENLABS_VOICE_ID` or the clip texts.

### 6. Start the agent

```bash
npm run dev        # development (tsx, no build step)
npm run build && npm start   # production
```

The agent binds to `0.0.0.0:8080`. Verify it's running:

```bash
curl http://localhost:8080/health
```

### 7. Make a test call

Call the Telnyx number. Watch stdout for real-time output. Logs are also written to `logs/` — each call produces two files: a full trace with every event and timing span, and a conversation-only file showing just what the caller and agent said. The conversation file is the easiest way to review what happened on a call without wading through timing data.

---

## Project structure

```
src/
├── index.ts              Entry point. HTTP server + Express + WebSocket, binds :8080
├── app.ts                Express routes: POST /webhooks, GET /health
├── config.ts             All configuration. The only place that reads process.env.
│                         Timing, model, and search knobs live here.
│
├── telephony/
│   ├── webhooks.ts       Telnyx Call Control events → answer, startStreaming, hangup
│   ├── telnyxClient.ts   Outbound Telnyx commands
│   ├── mediaStream.ts    /media WebSocket: audio in, TTS out, AudioSink implementation
│   └── audio.ts          mulaw ↔ Telnyx JSON frame encoding
│
├── dialog/
│   └── session.ts        DialogSession: per-call brain. State machine, turn loop,
│                         barge-in, filler dispatch. Start here when debugging call behavior.
│
├── stt/
│   └── transcriber.ts    Deepgram Nova-3 streaming. Emits SttEvent union.
│                         Reconnects with exponential backoff on dropped connections.
│
├── llm/
│   ├── router.ts         classify(): keyword intent routing, zero latency
│   ├── conversation.ts   respond(): Haiku/Opus tool-use loop, sentence streaming
│   ├── prompts.ts        System prompt, greeting prompt, never-fabricate contract
│   └── tools.ts          Tool schemas (HAIKU / OPUS) + dispatch() into knowledge
│
├── tts/
│   ├── elevenlabsClient.ts   synthesize(): text to streaming mulaw 8 kHz
│   ├── fillerStore.ts        Pre-generated clip loading and path conventions
│   └── genFillers.ts         One-time clip generation (npm run gen-fillers)
│
├── knowledge/
│   ├── db.ts             PostgreSQL pool + fetch() helper
│   ├── families.ts       recognizeCaller() — phone → parent + children + programs
│   ├── programs.ts       searchPrograms() + getProgramsByIds()
│   └── vectorstore.ts    embedTexts() + search() — pgvector cosine search
│
├── ingest/
│   └── buildVectorDb.ts  Offline KB builder (npm run ingest)
│
└── obs/
    └── logger.ts         Per-call pino logger: trace file + conversation transcript

db/
└── seed.sql              Schema + placeholder data. Run once against your Postgres.

data/                     KB source files (gitignored; replace with real content)
├── faqs.md
└── website_content.md

fillers/                  Pre-generated mulaw clips (gitignored; run npm run gen-fillers)
logs/                     Per-call logs (gitignored). Each call: trace + conversation files.
```

**Import boundary:** layers import strictly downward. `dialog` is the only layer that knows about `stt`, `llm`, `tts`, and `knowledge` together. `config` and `obs/logger` are imported everywhere but import no one. Lower layers (`knowledge`, `tts`, `stt`) never import `dialog` or `telephony`.
