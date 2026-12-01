import type { AgentMemory, GraphEdge, GraphExpansion, GraphNode, MemoryGraph, SearchResult } from "./types.js";

export function buildMemoryGraph(memories: AgentMemory[]): MemoryGraph {
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const memoryIds = new Set(memories.map((memory) => memory.id));

  for (const memory of memories) {
    nodes.set(memory.id, {
      id: memory.id,
      label: memory.title,
      type: "agent-memory",
      source_file: memory.repoNotePath ?? memory.source,
      source_location: memory.occurredAt,
      properties: {
        kind: memory.kind,
        state: memory.state,
        importance: memory.importance,
        usefulness: memory.usefulness,
        archiveCandidate: memory.archiveCandidate,
        occurredAt: memory.occurredAt,
        project: memory.project,
        harness: memory.harness,
        tags: memory.tags
      }
    });

    addEdge(nodes, edges, memory.id, `kind:${memory.kind}`, memory.kind, "kind", "IS_KIND");

    for (const tag of memory.tags) {
      addEdge(nodes, edges, memory.id, `tag:${tag}`, tag, "tag", "TAGGED");
    }

    for (const [type, value] of [["project", memory.project], ["harness", memory.harness]] as const) {
      if (value) addEdge(nodes, edges, memory.id, `${type}:${value}`, value, type, `IN_${type.toUpperCase()}`);
    }

    for (const id of memory.related) {
      if (memoryIds.has(id)) edges.push(edge(memory.id, id, "RELATED_TO", "INFERRED", 0.8));
    }
  }

  return { nodes: [...nodes.values()], links: edges };
}

export function expandFromGraph(memories: AgentMemory[], seeds: SearchResult[], limit = 8): GraphExpansion[] {
  const graph = buildMemoryGraph(memories);
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const seedIds = new Set(seeds.map(({ memory }) => memory.id));
  const adjacency = new Map<string, GraphEdge[]>();

  for (const edge of graph.links) {
    push(adjacency, edge.source, edge);
    push(adjacency, edge.target, { ...edge, source: edge.target, target: edge.source });
  }

  const found = new Map<string, GraphExpansion>();
  for (const seed of seeds) {
    const firstHop = adjacency.get(seed.memory.id) ?? [];
    for (const edge1 of firstHop) {
      const middle = edge1.target;
      // Direct neighbors (esp. RELATED_TO, the strongest relation) resolve to a memory here — record
      // them as 1-hop hits before deciding whether to route *through* them for 2-hop.
      const middleMemory = byId.get(middle);
      if (middleMemory && !seedIds.has(middleMemory.id)) {
        record(found, middleMemory, edgeScore(edge1.relation), `${seed.memory.title} -[${edge1.relation}]-> ${middleMemory.title}`);
      }
      // Q2: never route through hub nodes — `kind:`/`harness:` group everything of a type together,
      // and any node with degree > 20 is a de facto hub — so traversing them relates unrelated
      // memories. `tag:`, `project:`, and RELATED_TO pivots stay.
      if (isHub(middle, adjacency)) continue;
      const secondHop = adjacency.get(middle) ?? [];
      for (const edge2 of secondHop) {
        const memory = byId.get(edge2.target);
        if (!memory || seedIds.has(memory.id)) continue;
        const path = `${seed.memory.title} -[${edge1.relation}]-> ${middle} -[${edge2.relation}]-> ${memory.title}`;
        record(found, memory, edgeScore(edge1.relation) + edgeScore(edge2.relation), path);
      }
    }
  }

  return [...found.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

function record(found: Map<string, GraphExpansion>, memory: AgentMemory, score: number, path: string): void {
  const item = found.get(memory.id) ?? { memory, score: 0, paths: [] };
  item.score += score;
  item.paths.push(path);
  found.set(memory.id, item);
}

function addEdge(nodes: Map<string, GraphNode>, edges: GraphEdge[], source: string, target: string, label: string, type: string, edgeLabel: string): void {
  nodes.set(target, { id: target, label, type });
  edges.push(edge(source, target, edgeLabel, "EXTRACTED", 1));
}

function edge(source: string, target: string, relation: string, confidence: GraphEdge["confidence"], confidence_score: number): GraphEdge {
  return { source, target, relation, confidence, confidence_score };
}

function isHub(node: string, adjacency: Map<string, GraphEdge[]>): boolean {
  if (node.startsWith("kind:") || node.startsWith("harness:")) return true;
  return (adjacency.get(node)?.length ?? 0) > 20;
}

function push(map: Map<string, GraphEdge[]>, key: string, edge: GraphEdge): void {
  const list = map.get(key) ?? [];
  list.push(edge);
  map.set(key, list);
}

function edgeScore(label: string): number {
  return { RELATED_TO: 5, TAGGED: 3, IN_PROJECT: 2, IN_HARNESS: 1, IS_KIND: 1 }[label] ?? 1;
}
