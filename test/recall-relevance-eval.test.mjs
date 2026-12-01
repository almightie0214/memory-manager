import test from "node:test";
import assert from "node:assert/strict";

import { evaluateFixture, relayKnowledgePointers } from "../scripts/evaluate-recall-relevance.mjs";

const memory = ({ id, project, embedding }) => ({
  id,
  title: id,
  summary: `${id} summary`,
  content: `${id} content`,
  context: "",
  kind: "fact",
  lesson: "",
  action: "",
  evidence: "",
  related: [],
  project,
  harness: "codex",
  tags: [],
  importance: "medium",
  source: "",
  state: "promoted",
  usefulness: 0,
  archiveCandidate: false,
  archiveReason: "",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
  occurredAt: "2026-07-01T00:00:00.000Z",
  embeddingModel: "test-model",
  embeddingVersion: "test-model#text-v2",
  embeddingDim: embedding.length,
  embedding
});

const fixture = {
  schemaVersion: 1,
  config: {
    embedModel: "test-model",
    embeddingVersion: "test-model#text-v2",
    embeddingDim: 2,
    personalMinScore: 0.25,
    knowledgeMinScore: 0.5,
    personalLimit: 5,
    knowledgeLimit: 5,
    project: "auto-relay"
  },
  knownIrrelevantMemoryIds: ["cross-project"],
  corpus: {
    personal: [
      memory({ id: "cross-project", project: "memory-manager", embedding: [1, 0] }),
      memory({ id: "same-project", project: "auto-relay", embedding: [0, 1] })
    ],
    knowledge: [
      {
        path: "docs/knowledge/target.md",
        hash: "target",
        summary: "target summary",
        embedding: [1, 0],
        embedModel: "test-model",
        embedDim: 2,
        useCount: 0,
        missCount: 0
      },
      {
        path: "docs/knowledge/other.md",
        hash: "other",
        summary: "other summary",
        embedding: [0, 1],
        embedModel: "test-model",
        embedDim: 2,
        useCount: 0,
        missCount: 0
      }
    ]
  },
  queries: [
    {
      id: "q-explicit",
      bucket: "explicit_knowledge_path",
      text: "Use docs/knowledge/target.md",
      embedding: [1, 0],
      expectedKnowledgePaths: ["docs/knowledge/target.md"],
      source: {
        bound: true,
        historicalPersonalServed: true,
        historicalKnowledgeServed: true,
        personalEchoObserved: true,
        knowledgeEchoObserved: false
      }
    },
    {
      id: "q-general",
      bucket: "general_ar_task",
      text: "Handle the local task",
      embedding: [0, 1],
      expectedKnowledgePaths: [],
      source: {
        bound: false,
        historicalPersonalServed: true,
        historicalKnowledgeServed: true,
        personalEchoObserved: false,
        knowledgeEchoObserved: true
      }
    }
  ]
};

test("frozen recall evaluation separates candidate ranking from paths actually emitted to relay", async () => {
  const result = await evaluateFixture(fixture, {
    emitRecallInjection: async (_memories, _meta, io, knowledge) => {
      io.print("Memory context: C:/tmp/context.md");
      io.print(`mm-knowledge-served: ${knowledge.length}`);
      io.print(`mm-knowledge-paths: ${knowledge.map(({ path }) => `kn:${path}`).join(", ")}`);
    }
  });

  assert.equal(result.query_count, 2);
  assert.equal(result.nonempty_result_rate, 1);
  assert.equal(result.explicit_path_recall, 1);
  assert.equal(result.explicit_path_mrr, 1);
  assert.equal(result.p95_result_count, 1);
  assert.equal(result.fixture_embedding_coverage, 1);
  assert.equal(result.fixture_binding_rate, 0.5);
  assert.equal(result.knowledge_pointer_delivery_rate, 1);
  assert.equal(result.candidate_nonempty_result_rate, 1);
  assert.equal(result.candidate_explicit_path_recall, 1);
  assert.equal(result.candidate_explicit_path_mrr, 1);
  assert.equal(result.candidate_cross_project_personal_rate, 0.5);
  assert.equal(result.candidate_known_irrelevant_memory_rate, 0.5);
  assert.equal(result.candidate_personal_result_count, 2);
  assert.equal(result.candidate_knowledge_result_count, 2);
  assert.equal(result.delivered_knowledge_result_count, 2);
  assert.equal(result.personal_echo_coverage, 0.5);
  assert.equal(result.knowledge_echo_coverage, 0.5);
  assert.equal(result.mean_result_count, 1);
  assert.equal(result.full_result_set_rate, 0);
  assert.equal(result.samples.length, 2);
  assert.deepEqual(result.samples[0].returnedMemoryIds, [
    "cross-project",
    "kn:docs/knowledge/target.md"
  ]);
  assert.deepEqual(result.samples[0].scores, [1, 1]);
  assert.deepEqual(result.samples[0].results.knowledge.map(({ path }) => path), ["docs/knowledge/target.md"]);
  assert.deepEqual(result.samples[0].results.personal.map(({ id }) => id), ["cross-project"]);
  assert.deepEqual(result.samples[0].delivered.knowledge.map(({ path }) => path), ["docs/knowledge/target.md"]);
  assert.equal(typeof result.evaluation_ms, "number");
});

test("frozen recall evaluation records a zero-hit query without emitting an injection", async () => {
  const result = await evaluateFixture({
    ...fixture,
    queries: [
      {
        id: "q-empty",
        bucket: "general_ar_task",
        text: "No matching context",
        embedding: [-1, -1],
        expectedKnowledgePaths: [],
        source: {
          bound: true,
          historicalPersonalServed: false,
          historicalKnowledgeServed: false,
          personalEchoObserved: false,
          knowledgeEchoObserved: false
        }
      }
    ]
  }, {
    emitRecallInjection: async () => {
      assert.fail("an empty recall must not emit an injection");
    }
  });

  assert.equal(result.query_count, 1);
  assert.equal(result.nonempty_result_rate, 0);
  assert.equal(result.knowledge_pointer_delivery_rate, 0);
  assert.equal(result.candidate_nonempty_result_rate, 0);
  assert.equal(result.candidate_personal_result_count, 0);
  assert.equal(result.candidate_knowledge_result_count, 0);
  assert.equal(result.delivered_knowledge_result_count, 0);
  assert.deepEqual(result.samples[0].results, { personal: [], knowledge: [] });
  assert.deepEqual(result.samples[0].delivered, { knowledge: [] });
});

test("relay pointer parsing models AR's sixteen-pointer cap independently of the five-result target", () => {
  const paths = Array.from({ length: 17 }, (_, index) => `docs/knowledge/path-${index + 1}.md`);
  const block = [
    "Memory context: C:/tmp/context.md",
    "mm-knowledge-served: 17",
    `mm-knowledge-paths: ${paths.map((path) => `kn:${path}`).join(", ")}`
  ].join("\n");

  assert.deepEqual(relayKnowledgePointers(block), paths.slice(0, 16));
});

test("delivery observes production results beyond the expected knowledge top-N", async () => {
  const result = await evaluateFixture({
    ...fixture,
    config: {
      ...fixture.config,
      knowledgeLimit: 1
    },
    queries: [
      {
        id: "q-two-knowledge-hits",
        bucket: "general_ar_task",
        text: "Both knowledge summaries are relevant",
        embedding: [1, 1],
        expectedKnowledgePaths: [],
        source: {
          bound: true,
          historicalPersonalServed: false,
          historicalKnowledgeServed: false,
          personalEchoObserved: false,
          knowledgeEchoObserved: false
        }
      }
    ]
  }, {
    emitRecallInjection: async (_memories, _meta, io, knowledge) => {
      io.print(`mm-knowledge-paths: ${knowledge.map(({ path }) => `kn:${path}`).join(", ")}`);
    }
  });

  assert.equal(result.candidate_knowledge_result_count, 2);
  assert.equal(result.delivered_knowledge_result_count, 2);
  assert.equal(result.knowledge_pointer_delivery_rate, 1);
  assert.equal(result.p95_result_count, 2);
});

test("delivered knowledge preserves AR-visible order and extra emitted paths", async () => {
  const result = await evaluateFixture({
    ...fixture,
    queries: [
      {
        id: "q-emitted-order",
        bucket: "explicit_knowledge_path",
        text: "Target and other are both relevant",
        embedding: [1, 1],
        expectedKnowledgePaths: ["docs/knowledge/target.md"],
        source: {
          bound: true,
          historicalPersonalServed: false,
          historicalKnowledgeServed: false,
          personalEchoObserved: false,
          knowledgeEchoObserved: false
        }
      }
    ]
  }, {
    emitRecallInjection: async (_memories, _meta, io, knowledge) => {
      const reversed = [...knowledge].reverse().map(({ path }) => `kn:${path}`);
      io.print(`mm-knowledge-paths: ${[...reversed, "kn:docs/knowledge/unindexed.md"].join(", ")}`);
    }
  });

  assert.deepEqual(
    result.samples[0].delivered.knowledge.map(({ path }) => path),
    [
      "docs/knowledge/other.md",
      "docs/knowledge/target.md",
      "docs/knowledge/unindexed.md"
    ]
  );
  assert.equal(result.explicit_path_mrr, 0.5);
  assert.equal(result.candidate_knowledge_result_count, 2);
  assert.equal(result.delivered_knowledge_result_count, 3);
  assert.equal(result.knowledge_pointer_delivery_rate, 1);
  assert.equal(result.p95_result_count, 3);
});
