/**
 * The embedding singleton is shared by ingest and query — different model instances
 * would produce incomparable vectors, breaking search.
 */

import { fetch as dbFetch } from "./db.js";
import { settings } from "../config.js";

// First call downloads ~90 MB ONNX model; warm at ~10–50 ms after that.
let extractor: any = null;

async function getExtractor(): Promise<any> {
  if (extractor) return extractor;
  // Dynamic import avoids a top-level await and keeps the module loadable
  // before the model is needed (ingest vs. runtime paths).
  const { pipeline } = await import("@huggingface/transformers");
  extractor = await pipeline("feature-extraction", settings.embeddingModel);
  return extractor;
}

// Embedding dimension must match settings.embeddingDim (384-dim MiniLM).
export const SCHEMA_DDL = `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS kb_chunks (
    id          bigserial PRIMARY KEY,
    source      text   NOT NULL,
    heading     text,
    content     text   NOT NULL,
    embedding   vector(${settings.embeddingDim}) NOT NULL
);

CREATE INDEX IF NOT EXISTS kb_chunks_embedding_idx
    ON kb_chunks USING hnsw (embedding vector_cosine_ops);
`;

export interface Passage {
  source: string;
  heading: string | null;
  content: string;
  score: number;
}

/** pooling:"mean" + normalize:true produces unit vectors, required for cosine similarity via <=>. */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  const model = await getExtractor();
  const out = await model(texts, { pooling: "mean", normalize: true });
  return out.tolist() as number[][];
}

/** Structured "not found" sentinel so Claude always receives a non-empty object. */
type SearchResult =
  | { found: true; passages: Passage[] }
  | { found: false; reason: string };

export async function search(query: string, topK = 4): Promise<SearchResult> {
  const [vec] = await embedTexts([query]);
  const pgVec = `[${vec.join(",")}]`;

  const rows = await dbFetch<{
    source: string;
    heading: string | null;
    content: string;
    score: number;
  }>(
    `SELECT source, heading, content,
            (1 - (embedding <=> $1::vector)) AS score
     FROM kb_chunks
     ORDER BY embedding <=> $1::vector
     LIMIT $2`,
    [pgVec, topK]
  );

  if (rows.length === 0) {
    return { found: false, reason: "no relevant policy found" };
  }
  return { found: true, passages: rows };
}
