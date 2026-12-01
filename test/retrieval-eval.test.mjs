import test from "node:test";
import assert from "node:assert/strict";
import { retrievalMetrics, assertRetrievalThresholds } from "../dist/retrieval-eval.js";

test("retrieval metrics match hand-calculated graded relevance and duplicate clusters", () => {
  const result = retrievalMetrics([
    { id: "b", embedding: [1, 0], cluster: "same" },
    { id: "x", embedding: [1, 0], cluster: "same" },
    { id: "a", embedding: [0, 1], cluster: "other" },
  ], { a: 3, b: 1 }, 3);
  assert.equal(result.recall, 1);
  assert.equal(result.mrr, 1);
  assert.equal(result.ndcg, (1 + 7 / 2) / (7 + 1 / Math.log2(3)));
  assert.equal(result.diversity, 2 / 3);
  assert.equal(result.redundancy, 1 / 3);
  assert.equal(retrievalMetrics([{ id: "x", embedding: [1], cluster: "x" }, { id: "a", embedding: [1], cluster: "a" }], { a: 1 }, 2).mrr, 0.5);
  assert.deepEqual(retrievalMetrics([], { a: 1 }, 3), { recall: 0, mrr: 0, ndcg: 0, diversity: 0, redundancy: 0 });
  assert.equal(retrievalMetrics([{ id: "a", embedding: [1], cluster: "a" }, { id: "a", embedding: [1], cluster: "a" }], { a: 1 }, 2).recall, 1);
});

test("regression gate fails closed for low, missing, or nonfinite metrics", () => {
  const good = { recall: 0.8, mrr: 1, ndcg: 0.9, diversity: 0.8, redundancy: 0.2 };
  const thresholds = { recall: 0.7, mrr: 0.9, ndcg: 0.8, diversity: 0.7, redundancy: 0.3 };
  assert.doesNotThrow(() => assertRetrievalThresholds(good, thresholds));
  for (const metric of ["recall", "mrr", "ndcg", "diversity"]) {
    assert.throws(() => assertRetrievalThresholds({ ...good, [metric]: 0 }, thresholds), new RegExp(metric));
    assert.throws(() => assertRetrievalThresholds({ ...good, [metric]: NaN }, thresholds), new RegExp(metric));
  }
  assert.throws(() => assertRetrievalThresholds({ ...good, redundancy: 1 }, thresholds), /redundancy/);
  assert.throws(() => assertRetrievalThresholds({}, thresholds), /recall/);
});
