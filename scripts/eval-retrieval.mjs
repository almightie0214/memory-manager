import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertRetrievalThresholds, retrievalMetrics } from "../dist/retrieval-eval.js";
import { makeStore, memoryTemplate } from "./verify-lib.mjs";

const fixture = JSON.parse(readFileSync(new URL("../test/fixtures/retrieval-benchmark.json", import.meta.url), "utf8"));
assert.equal(fixture.version, 1);
assert.equal(fixture.documents.length, 24, "Corpus size changed: review benchmark and thresholds together");
assert.equal(fixture.queries.length, 16, "Query coverage changed: review benchmark and thresholds together");
const documents = new Map(fixture.documents.map(doc => [doc.id, doc]));
assert.equal(documents.size, fixture.documents.length, "Duplicate document ids");
assert.equal(new Set(fixture.queries.map(q => q.id)).size, fixture.queries.length, "Duplicate query ids");
for (const item of [...fixture.documents, ...fixture.queries]) {
  assert.equal(item.embedding.length, 5);
  assert(item.embedding.every(Number.isFinite));
  assert(item.embedding.some(value => value !== 0));
}
for (const query of fixture.queries) {
  if (query.id.includes("-multilingual")) {
    const multilingual = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
    assert(multilingual.test(query.text), `${query.id} lost its multilingual text`);
    assert(Object.keys(query.relevance).some(id => multilingual.test(documents.get(id)?.text ?? "")), `${query.id} needs a multilingual relevant document`);
    if (query.id.endsWith("-only")) assert(!/[a-z0-9]/i.test(query.text), `${query.id} must not rely on ASCII identifier matches`);
  }
  assert(Object.keys(query.relevance).length > 0, "Every query needs relevance judgments");
  for (const [id, grade] of Object.entries(query.relevance)) {
    assert(documents.has(id), `Unknown judgment ${id}`);
    assert(Number.isInteger(grade) && grade >= 1 && grade <= 3);
  }
}

// This gate must never contact a provider, even when a developer has live provider settings.
globalThis.fetch = async () => { throw new Error("Retrieval evaluation attempted network access"); };
const dataDir = mkdtempSync(join(tmpdir(), "retrieval-eval-"));
try {
  const store = await makeStore(dataDir, { minScore: fixture.minScore });
  writeFileSync(join(dataDir, "memories.jsonl"), fixture.documents.map(doc => JSON.stringify(memoryTemplate({
    id: doc.id, title: doc.text, summary: "", state: "promoted",
    embedding: doc.embedding, embeddingDim: doc.embedding.length,
  }))).join("\n") + "\n");
  const results = {};
  const coreResults = {};
  for (const retrievalMode of ["dense", "hybrid-rrf", "hybrid-rrf-mmr"]) {
    const samples = [];
    for (const query of fixture.queries) {
      const hits = await store.search(query.text, {
        retrievalMode, queryEmbedding: query.embedding, limit: fixture.k,
        rrfK: fixture.rrfK, mmrLambda: fixture.mmrLambda, mmrCandidates: 50,
      });
      samples.push({ id: query.id, metrics: retrievalMetrics(hits.map(({ memory }) => ({
        id: memory.id, embedding: memory.embedding, cluster: documents.get(memory.id).cluster,
      })), query.relevance, fixture.k) });
    }
    const average = rows => Object.fromEntries(Object.keys(rows[0].metrics).map(key => [key,
      rows.reduce((sum, sample) => sum + sample.metrics[key], 0) / rows.length,
    ]));
    results[retrievalMode] = average(samples);
    coreResults[retrievalMode] = average(samples.filter(sample => !sample.id.endsWith("-only")));
    if (retrievalMode !== "dense") {
      for (const sample of samples.filter(sample => sample.id.endsWith("-only"))) {
        assert.equal(sample.metrics.mrr, 1, `${retrievalMode}: ${sample.id} must rank the multilingual answer first`);
      }
    }
  }
  console.log(`Frozen retrieval benchmark v${fixture.version}: ${documents.size} documents, ${fixture.queries.length} queries, K=${fixture.k}`);
  console.table(Object.fromEntries(Object.entries(results).map(([mode, metrics]) => [mode,
    Object.fromEntries(Object.entries(metrics).map(([key, value]) => [key, Number(value.toFixed(6))])),
  ])));
  for (const [mode, metrics] of Object.entries(results)) {
    assertRetrievalThresholds(metrics, fixture.thresholds[mode], mode);
    assertRetrievalThresholds(coreResults[mode], fixture.coreThresholds[mode], `${mode} core scenarios`);
  }
  const dense = results.dense;
  const hybrid = results["hybrid-rrf"];
  const mmr = results["hybrid-rrf-mmr"];
  assert(hybrid.recall >= dense.recall && hybrid.ndcg >= dense.ndcg, "Hybrid must retain dense relevance quality");
  assert(mmr.diversity > hybrid.diversity && mmr.redundancy < hybrid.redundancy, "MMR must improve diversity and redundancy");
  console.log("Retrieval Eval Gate passed (absolute thresholds + comparative checks).");
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
