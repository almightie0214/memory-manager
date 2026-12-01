import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tokenize, bm25Scores, rankHybrid } from "../dist/retrieval-hybrid.js";
import { cosineSimilarity } from "../dist/math.js";
import { makeStore, memoryTemplate } from "../scripts/verify-lib.mjs";
import { loadConfig } from "../dist/config.js";

test("tokenizer retains identifiers and paths, splits code words, and covers CJK/Hangul", () => {
  const tokens = tokenize("parseHTTPResponse snake_case src/store.ts E_CONN_RESET HTTP500 캐시무효화 数据库接続");
  for (const token of ["parsehttpresponse", "parse", "http", "response", "snake_case", "snake", "case", "src/store.ts", "store", "ts", "e_conn_reset", "http500", "캐시", "무효", "数据", "接続"]) {
    assert(tokens.includes(token), token);
  }
  assert.deepEqual(tokenize("Ｃａｃｈｅ"), tokenize("Cache"));
  assert.deepEqual(tokenize(" !!! "), []);
  assert.deepEqual(tokenize("CACHE cache"), ["cache", "cache"]);
});

test("BM25 uses corpus IDF, saturates frequency, normalizes length, and ignores missing terms", () => {
  const scores = bm25Scores("needle", ["needle", "needle needle needle", "needle " + "noise ".repeat(100), "noise"]);
  assert(scores[1] > scores[0]);
  assert(scores[1] < scores[0] * 3);
  assert(scores[0] > scores[2]);
  assert.equal(scores[3], 0);
  assert.deepEqual(bm25Scores("", ["", "word"]), [0, 0]);
  assert.deepEqual(bm25Scores("word", []), []);
  assert(bm25Scores("rare", ["rare common", "common", "common"])[0] > bm25Scores("common", ["rare common", "common", "common"])[0]);
  assert.equal(bm25Scores("needle", ["needle", "noise"])[0], Math.log(2));
});

const hit = (id, text, embedding, score) => ({ memory: memoryTemplate({ id, title: text, summary: "", embedding, embeddingDim: embedding.length }), score, rankScore: score });

test("RRF combines ranks, excludes zero lexical hits, and preserves dense scores", () => {
  const pool = [hit("dense", "generic", [1, 0], 1), hit("exact", "E_CONN_RESET", [0.9, 0.1], 0.9)];
  const results = rankHybrid("E_CONN_RESET", pool, { retrievalMode: "hybrid-rrf", rrfK: 60, limit: 2 });
  assert.equal(results[0].memory.id, "exact");
  assert.equal(results[0].score, 0.9);
  assert.equal(results[0].rankScore, 0.9);
  assert.equal(results[0].fusedScore, 1 / 62 + 1 / 61);
  assert.equal(results[1].fusedScore, 1 / 61);
  assert.deepEqual(pool.map(h => h.memory.id), ["dense", "exact"]);
});

test("MMR penalizes duplicate vectors and lambda=1 preserves fused order", () => {
  const pool = [hit("a", "cache", [1, 0], 1), hit("b", "cache", [1, 0], 0.99), hit("c", "cache recovery", [0.5, 0.866], 0.8)];
  const options = { retrievalMode: "hybrid-rrf-mmr", limit: 2, mmrLambda: 0.5 };
  assert.deepEqual(rankHybrid("cache", pool, options).map(h => h.memory.id), ["a", "c"]);
  assert.deepEqual(rankHybrid("cache", pool, { ...options, mmrLambda: 1 }).map(h => h.memory.id), ["a", "b"]);
  assert.deepEqual(rankHybrid("cache", pool, { ...options, limit: 0 }), []);
  assert.throws(() => rankHybrid("cache", pool, { ...options, mmrLambda: NaN }), /mmrLambda/);
  assert.throws(() => rankHybrid("cache", pool, { ...options, rrfK: -1 }), /rrfK/);
  assert.throws(() => rankHybrid("cache", pool, { ...options, mmrCandidates: 1.5 }), /mmrCandidates/);
  assert.throws(() => rankHybrid("cache", pool, { ...options, limit: -1 }), /limit/);
  assert.equal(rankHybrid("cache", pool, { ...options, mmrCandidates: 1 }).length, 2);
});

test("hybrid ties are deterministic, missing lexical matches remain dense-ranked, and inputs are untouched", () => {
  const pool = [hit("b", "same", [1, 0], 1), hit("a", "same", [1, 0], 1)];
  const before = structuredClone(pool);
  for (const retrievalMode of ["hybrid-rrf", "hybrid-rrf-mmr"]) {
    const options = { retrievalMode, limit: 10 };
    assert.deepEqual(rankHybrid("same", pool, options), rankHybrid("same", [...pool].reverse(), options));
    assert.deepEqual(rankHybrid("absent", pool, options).map(h => h.memory.id), ["a", "b"]);
    assert.deepEqual(rankHybrid("", [], options), []);
  }
  assert.deepEqual(pool, before);
});

test("MMR conservatively penalizes overflowed pairwise similarities without nonfinite telemetry", () => {
  const pool = [hit("a", "cache", [1e308, 0], 0), hit("b", "cache", [1e308, 0], 0)];
  const result = rankHybrid("cache", pool, { retrievalMode: "hybrid-rrf-mmr", limit: 2 });
  assert(result.every(hit => Number.isFinite(hit.mmrScore)));
  assert.deepEqual(result.map(hit => hit.memory.id), ["a", "b"]);
});

test("retrieval config defaults, valid overrides and invalid-value fallbacks", () => {
  const keys = ["SELF_IMPROVE_RETRIEVAL_MODE", "SELF_IMPROVE_RETRIEVAL_RRF_K", "SELF_IMPROVE_RETRIEVAL_MMR_LAMBDA", "SELF_IMPROVE_RETRIEVAL_MMR_CANDIDATES"];
  const original = keys.map(key => process.env[key]);
  try {
    keys.forEach(key => delete process.env[key]);
    assert.equal(loadConfig().retrievalMode, "dense");
    assert.equal(loadConfig().retrievalRrfK, 60);
    assert.equal(loadConfig().retrievalMmrLambda, 0.7);
    assert.equal(loadConfig().retrievalMmrCandidates, 50);
    ["hybrid-rrf-mmr", "20", "0", "10"].forEach((value, i) => { process.env[keys[i]] = value; });
    assert.equal(loadConfig().retrievalMode, "hybrid-rrf-mmr");
    assert.equal(loadConfig().retrievalRrfK, 20);
    assert.equal(loadConfig().retrievalMmrLambda, 0);
    assert.equal(loadConfig().retrievalMmrCandidates, 10);
    ["invalid", "Infinity", "1.1", "1.5"].forEach((value, i) => { process.env[keys[i]] = value; });
    assert.equal(loadConfig().retrievalMode, "dense");
    assert.equal(loadConfig().retrievalRrfK, 60);
    assert.equal(loadConfig().retrievalMmrLambda, 0.7);
    assert.equal(loadConfig().retrievalMmrCandidates, 50);
  } finally {
    keys.forEach((key, i) => { if (original[i] === undefined) delete process.env[key]; else process.env[key] = original[i]; });
  }
});

test("all store modes preserve relevance, trust, identity, filters and raw cosine", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hybrid-contract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = { state: "promoted", embeddingDim: 2, embedding: [0.8, 0.6], title: "E_CONN_RESET", tags: ["alpha"] };
  const rows = [
    memoryTemplate({ ...base, id: "eligible" }),
    memoryTemplate({ ...base, id: "below", embedding: [0.1, 0.99], importance: "critical", usefulness: 100 }),
    memoryTemplate({ ...base, id: "candidate", state: "candidate" }),
    memoryTemplate({ ...base, id: "stale", embeddingVersion: "old#text-v2" }),
    memoryTemplate({ ...base, id: "dimension", embeddingDim: 3, embedding: [1, 0, 0] }),
    memoryTemplate({ ...base, id: "project", project: "other" }),
    memoryTemplate({ ...base, id: "harness", harness: "other" }),
    memoryTemplate({ ...base, id: "kind", kind: "failure" }),
    memoryTemplate({ ...base, id: "tags", tags: ["other"] }),
  ];
  writeFileSync(join(dir, "memories.jsonl"), rows.map(JSON.stringify).join("\n") + "\n");
  const store = await makeStore(dir, { minScore: 0.5 });
  for (const retrievalMode of ["dense", "hybrid-rrf", "hybrid-rrf-mmr"]) {
    const results = await store.search("E_CONN_RESET", { queryEmbedding: [1, 0], project: "p", harness: "h", kinds: ["insight"], tags: ["alpha", "beta"], retrievalMode });
    assert.deepEqual(results.map(h => h.memory.id), ["eligible"]);
    assert.equal(results[0].score, cosineSimilarity([1, 0], base.embedding));
    if (retrievalMode !== "dense") assert.equal(results[0].retrievalMode, retrievalMode);
  }
  const opts = { queryEmbedding: [1, 0] };
  assert.deepEqual(await store.search("query", opts), await store.search("query", { ...opts, retrievalMode: "dense" }));
  const configured = await makeStore(dir, { minScore: 0.5, retrievalMode: "hybrid-rrf-mmr", retrievalRrfK: 20, retrievalMmrLambda: 1 });
  assert.deepEqual(await configured.search("E_CONN_RESET", opts), await store.search("E_CONN_RESET", { ...opts, retrievalMode: "hybrid-rrf-mmr", rrfK: 20, mmrLambda: 1 }));
  assert.deepEqual(await configured.search("query", { ...opts, retrievalMode: "dense" }), await store.search("query", opts));
});
