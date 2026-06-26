/**
 * Build the pgvector knowledge base from source markdown.
 *
 * faqs.md:            one chunk per ## Q&A pair; embed question text only.
 * website_content.md: one chunk per ## section with 1–2 sentence overlap between chunks.
 *
 * Run: npm run ingest  (sources default to data/)
 */

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { openPool, closePool, fetch } from "../knowledge/db.js";
import { embedTexts, SCHEMA_DDL } from "../knowledge/vectorstore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Data sources live in data/.
const DEFAULT_SOURCES = [
  path.resolve(__dirname, "../../data/faqs.md"),
  path.resolve(__dirname, "../../data/website_content.md"),
];

export interface Chunk {
  source: string;
  heading: string | null;
  content: string;
  embedText: string; // text used for the embedding vector
}

export function chunkMarkdown(filePath: string): Chunk[] {
  const source = path.basename(filePath);
  const text = readFileSync(filePath, "utf8");
  const isFaqs = source === "faqs.md";
  const chunks: Chunk[] = [];

  // Split on ## headings (level 2+); keep the heading line with its body.
  const sections = text.split(/(?=^##+ )/m).filter((s) => s.trim());

  let prevLastSentence = ""; // one-sentence overlap buffer for website_content

  for (const section of sections) {
    const lines = section.split("\n");
    const headingLine = lines[0] ?? "";
    const heading = headingLine.replace(/^#+\s*/, "").trim() || null;
    const body = lines.slice(1).join("\n").trim();

    if (!body && !heading) continue;

    const content = section.trim();

    if (isFaqs) {
      const embedText = heading ?? content.split("\n")[0];
      chunks.push({ source, heading, content, embedText });
    } else {
      const withOverlap = prevLastSentence ? `${prevLastSentence}\n\n${content}` : content;
      chunks.push({ source, heading, content: withOverlap, embedText: content });

      const sentences = content.match(/[^.!?]+[.!?]+/g) ?? [];
      prevLastSentence = sentences.slice(-1)[0]?.trim() ?? "";
    }
  }

  return chunks;
}

export async function ensureSchema(): Promise<void> {
  // Execute each statement individually (pg driver doesn't support multi-stmt).
  for (const stmt of SCHEMA_DDL.split(";").map((s) => s.trim()).filter(Boolean)) {
    await fetch(`${stmt};`);
  }
}

export async function upsertChunks(chunks: Chunk[]): Promise<number> {
  if (chunks.length === 0) return 0;

  // Group by source so we can DELETE + INSERT atomically per source.
  const bySource = new Map<string, Chunk[]>();
  for (const c of chunks) {
    if (!bySource.has(c.source)) bySource.set(c.source, []);
    bySource.get(c.source)!.push(c);
  }

  let total = 0;
  for (const [source, sourceChunks] of bySource) {
    await fetch("DELETE FROM kb_chunks WHERE source = $1", [source]);

    const embedVectors = await embedTexts(sourceChunks.map((c) => c.embedText));

    for (let i = 0; i < sourceChunks.length; i++) {
      const c = sourceChunks[i];
      const vec = `[${embedVectors[i].join(",")}]`;
      await fetch(
        `INSERT INTO kb_chunks (source, heading, content, embedding)
         VALUES ($1, $2, $3, $4::vector)`,
        [c.source, c.heading, c.content, vec]
      );
      total++;
    }
    console.log(`  ${source}: ${sourceChunks.length} chunks`);
  }
  return total;
}

export async function build(sources: string[]): Promise<void> {
  console.log("Building knowledge base...");
  await openPool();
  try {
    await ensureSchema();
    console.log("Schema ready.");

    for (const src of sources) {
      console.log(`Chunking ${path.basename(src)}...`);
      const chunks = chunkMarkdown(src);
      const written = await upsertChunks(chunks);
      console.log(`  → ${written} chunks written`);
    }
    console.log("Done.");
  } finally {
    await closePool();
  }
}

async function main(argv: string[]): Promise<void> {
  const sources =
    argv.length > 0
      ? argv.map((a) => path.resolve(a.replace(/^~/, os.homedir())))
      : DEFAULT_SOURCES;

  const missing = sources.filter((p) => !existsSync(p));
  if (missing.length > 0) {
    console.error(`Source file(s) not found: ${missing.join(", ")}`);
    process.exit(1);
  }
  await build(sources);
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err);
  process.exit(1);
});
