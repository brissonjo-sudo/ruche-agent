// Generic, fully-local semantic search -- explicit request: replace the
// hardcoded keyword-list matching used for skill triggering and tool
// relevance filtering with real embeddings, WITHOUT sending anything
// to a cloud embedding API. @xenova/transformers runs a small model
// entirely in-process via ONNX Runtime, downloaded once on first use --
// no network call at inference time, no data leaves the machine, which is
// the whole point given the earlier "on ne veut pas que les infos bougent
// du local" constraint that ruled out provider-side prompt caching too.
//
// Cache location: backend-node/embedding (explicit request, moved back
// in-project from DATA_DIR -- note the tradeoff this reintroduces: the
// library's own default is `./.cache` relative to itself, i.e. INSIDE
// node_modules/@xenova/transformers, which a plain `npm install` DOES wipe
// (verified live), silently forcing the ~560MB bge-m3 re-download on the
// next server start. This folder is a sibling of node_modules, not inside
// it, so an `npm install` alone won't touch it -- but it's still inside the
// project, so a `git clean`, a fresh clone, or deleting the whole folder
// loses the cache and re-downloads. Gitignored (see .gitignore) so it's
// never committed. DATA_DIR (~/.ruche-agent) survives all of that, at
// the cost of not being co-located with the project -- that was the
// original tradeoff picked here; this reverses it on request.
//
// Model choice matters here more than it might seem: all-MiniLM-L6-v2 (the
// usual default for this kind of thing) is excellent within one language
// but weak cross-lingual -- measured live, French query vs. English content
// scored only ~0.24 cosine similarity for a genuine same-meaning pair vs.
// ~0.11 for something unrelated, a thin margin. This app's tool/skill
// descriptions are in English while the person's own messages are in
// French, so that gap would have mattered on every single query.
// paraphrase-multilingual-MiniLM-L12-v2 (also on the Xenova hub) measured
// ~0.67-0.74 for the same French/English pairs vs. ~0.10 for unrelated --
// a real, wide, usable margin -- and was the pick for a while on that
// basis.
//
// Upgraded to BAAI/bge-m3 (Xenova/bge-m3 ONNX build) after a live, confirmed
// miss where MiniLM scored relevant French queries too low to make the
// candidate pool (see tool-relevance.ts). Same benchmark re-run with bge-m3:
// the right tools ranked top-1..3 consistently. Two real costs that
// come with it: (1) ~2GB download and ~150s cold load the first time the
// process needs it (vs. ~3s/470MB for MiniLM) -- mitigated by warmup()
// below, called fire-and-forget at server startup so it's resolved by the
// time a real request needs it, instead of lazily blocking the first user
// message; (2) its raw cosine scores are much more tightly clustered
// (~0.58-0.79 across BOTH relevant and irrelevant candidates in the same
// test, vs. MiniLM's wide spread including negative scores) -- an absolute
// score threshold that worked for MiniLM is meaningless here, which is why
// tool-relevance.ts and skill-relevance.ts now select by rank (top-K) from
// this module's results instead of a score cutoff; ranking quality, not
// the raw score value, is what's reliable with this model.
const EMBEDDING_MODEL = 'Xenova/bge-m3';
//
// Storage is a single SQLite table (already-present dependency, no new
// database service) with brute-force cosine similarity computed in JS --
// at the scale this app actually has (hundreds to a few thousand items:
// chart templates, skills, tool definitions), a dedicated vector database
// would be pure overhead for zero real benefit.
import path from 'path';
import { BACKEND_DIR } from '../app-paths';
import { db } from '../db';

db.exec(`
CREATE TABLE IF NOT EXISTS vector_index (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  embed_text TEXT NOT NULL,
  payload TEXT NOT NULL,
  embedding BLOB NOT NULL,
  PRIMARY KEY (namespace, key)
);
`);

// Singleton-loaded -- the model (and the transformers.js library itself,
// ESM-only, hence the dynamic import from this CommonJS project) is shared
// across every caller. No longer purely lazy now that the model is bge-m3:
// its ~150s cold load is too long to eat on whatever the first real request
// happens to be (tool/skill relevance run on nearly every turn already, not
// some rarely-touched feature) -- see warmup() below, called fire-and-forget
// at server startup so this has almost always already resolved by request
// time instead of stalling the person's first message.
let embedderPromise: Promise<any> | null = null;
async function getEmbedder(): Promise<any> {
  if (!embedderPromise) {
    embedderPromise = (async () => {
      // @ts-ignore -- not installed by the light install, see scripts/install-light.js
      const { pipeline, env } = await import('@xenova/transformers');
      env.cacheDir = path.join(BACKEND_DIR, 'embedding') + path.sep;
      return pipeline('feature-extraction', EMBEDDING_MODEL);
    })();
  }
  return embedderPromise;
}

// Fire-and-forget at server startup (see server.ts) -- resolves the ~150s
// cold load in the background instead of on the first real request.
export function warmupEmbedder(): void {
  getEmbedder().catch((err) => {
    if (err?.code === 'MODULE_NOT_FOUND' && err.message.includes("'@xenova/transformers'")) {
      console.log('[vector-search] Local semantic search is off: the light install does not include it.');
      return;
    }
    console.error('[vector-search] embedder warmup failed:', err);
  });
}

export async function embed(text: string): Promise<Float32Array> {
  const embedder = await getEmbedder();
  const output = await embedder(text, { pooling: 'mean', normalize: true });
  return output.data as Float32Array;
}

function toBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function fromBuffer(buf: Buffer): Float32Array {
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  // Both vectors are already normalized (pooling: 'mean', normalize: true
  // above), so dot product alone IS the cosine similarity -- no need to
  // divide by magnitudes on every comparison.
  return dot;
}

// bge-m3's actual output width -- see EMBEDDING_MODEL above. Checked on
// every upsert (not just assumed from embed_text matching) after a live,
// confirmed bug: the chart-template library's 198 embeddings were written
// under the PRIOR model (MiniLM, 384-dim) and, because their embed_text
// never changed across the later bge-m3 upgrade, the skip-if-unchanged logic
// below kept them frozen at 384 dims forever -- cosineSimilarity then summed
// a 1024-dim query vector against a 384-dim stored one, `b[i]` reading
// `undefined` past index 384 and poisoning every dot product to NaN. Search
// results still "worked" (no error, no empty response) but were 100%
// non-discriminating: verified live, "donut chart", "radial chart", and a
// completely unrelated query all returned the exact same alphabetically-first
// templates (NaN comparisons fall back to insertion order in V8's sort) --
// the actual root cause of custom visuals never matching what was asked for.
const EMBEDDING_DIM = 1024;

// Skips re-embedding when the exact same text was already indexed under
// this namespace/key AND the stored vector is already the current model's
// width (the common case on every server restart, once a library like the
// 559 chart templates has been indexed the first time) -- embedding is the
// only genuinely slow part of this, everything else is a cheap SQLite write.
export async function upsertEmbedding(namespace: string, key: string, embedText: string, payload: unknown): Promise<void> {
  const existing = db
    .prepare('SELECT embed_text, LENGTH(embedding) AS embLen FROM vector_index WHERE namespace = ? AND key = ?')
    .get(namespace, key) as { embed_text: string; embLen: number } | undefined;
  if (existing && existing.embed_text === embedText && existing.embLen === EMBEDDING_DIM * 4) return;
  const vec = await embed(embedText);
  db.prepare(
    'INSERT OR REPLACE INTO vector_index (namespace, key, embed_text, payload, embedding) VALUES (?, ?, ?, ?, ?)'
  ).run(namespace, key, embedText, JSON.stringify(payload), toBuffer(vec));
}

export function removeStaleEmbeddings(namespace: string, keepKeys: string[]): void {
  const placeholders = keepKeys.map(() => '?').join(',');
  if (keepKeys.length === 0) {
    db.prepare('DELETE FROM vector_index WHERE namespace = ?').run(namespace);
    return;
  }
  db.prepare(`DELETE FROM vector_index WHERE namespace = ? AND key NOT IN (${placeholders})`).run(namespace, ...keepKeys);
}

export interface SearchResult<T> {
  key: string;
  payload: T;
  score: number;
}

export async function searchSimilar<T = unknown>(
  namespace: string,
  queryText: string,
  topK: number
): Promise<SearchResult<T>[]> {
  const rows = db
    .prepare('SELECT key, payload, embedding FROM vector_index WHERE namespace = ?')
    .all(namespace) as { key: string; payload: string; embedding: Buffer }[];
  if (rows.length === 0) return [];
  const queryVec = await embed(queryText);
  // Defense in depth against the dimension-mismatch bug fixed in
  // upsertEmbedding above: a row whose stored vector isn't the same width as
  // the live query vector can't be scored meaningfully (see that comment for
  // exactly how this silently degraded to NaN/alphabetical-order results
  // before) -- skip it here too rather than trust every write path got the
  // upsertEmbedding fix.
  const scored = rows
    .filter((row) => row.embedding.length === queryVec.length * 4)
    .map((row) => ({
      key: row.key,
      payload: JSON.parse(row.payload) as T,
      score: cosineSimilarity(queryVec, fromBuffer(row.embedding))
    }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}
