import type { MemoryCheckpoint } from "./checkpoints.js";
import { downwardStates, normalizeState } from "./extraction.js";
import type { AgentMemory } from "./types.js";

export type PipelineOffsets = {
  checkpointOffset: number;
  eventOffset: number;
};

export function planDrainProgress(
  current: PipelineOffsets,
  outcome: PipelineOffsets
): PipelineOffsets {
  return {
    checkpointOffset: Math.max(
      current.checkpointOffset,
      outcome.checkpointOffset
    ),
    eventOffset: Math.max(current.eventOffset, outcome.eventOffset),
  };
}

function isSameStream(
  left: MemoryCheckpoint,
  right: MemoryCheckpoint
): boolean {
  return (
    Boolean(left.harness) &&
    Boolean(left.cwd) &&
    left.harness === right.harness &&
    left.cwd === right.cwd
  );
}

export function planCheckpointRun(
  checkpoints: MemoryCheckpoint[],
  offset: number
): {
  runEnd: number;
  previousBoundary?: MemoryCheckpoint;
  coalesced: number;
} {
  const runStart = checkpoints[offset];
  if (!runStart) {
    return { runEnd: offset, previousBoundary: undefined, coalesced: 0 };
  }
  let runEnd = offset;
  while (
    runEnd + 1 < checkpoints.length &&
    isSameStream(checkpoints[runEnd + 1]!, runStart)
  ) {
    runEnd += 1;
  }

  let previousBoundary = checkpoints[offset - 1];
  if (runStart.harness && runStart.cwd) {
    for (let cursor = offset - 1; cursor >= 0; cursor -= 1) {
      const candidate = checkpoints[cursor]!;
      if (
        candidate.harness === runStart.harness &&
        candidate.cwd === runStart.cwd
      ) {
        previousBoundary = candidate;
        break;
      }
    }
  }
  return {
    runEnd,
    previousBoundary,
    coalesced: runEnd - offset,
  };
}

export function clampOffsets(
  offsets: PipelineOffsets,
  checkpointCount: number,
  eventCount: number
): PipelineOffsets {
  return {
    checkpointOffset: Math.min(
      Math.max(0, offsets.checkpointOffset),
      checkpointCount
    ),
    eventOffset: Math.min(Math.max(0, offsets.eventOffset), eventCount),
  };
}

export function planRotation(input: {
  checkpointOffset: number;
  eventOffset: number;
  checkpoints: Array<Record<string, unknown>>;
  events: Array<Record<string, unknown>>;
  cap: number;
}): {
  checkpointCut: number;
  eventCut: number;
  nextState: PipelineOffsets;
} {
  const cap = Math.max(1, Math.floor(input.cap));
  let eventCut = Math.min(
    Math.max(0, input.events.length - cap),
    Math.max(0, input.eventOffset)
  );
  let checkpointCut = Math.min(
    Math.max(0, input.checkpoints.length - cap),
    Math.max(0, input.checkpointOffset)
  );

  if (input.checkpointOffset < input.checkpoints.length) {
    checkpointCut = 0;
    if (input.events.length <= cap * 4) {
      return {
        checkpointCut: 0,
        eventCut: 0,
        nextState: {
          checkpointOffset: input.checkpointOffset,
          eventOffset: input.eventOffset,
        },
      };
    }
    const oldest = input.checkpoints[input.checkpointOffset];
    const previous = input.checkpoints[input.checkpointOffset - 1];
    let boundary = previous
      ? String(previous.receivedAt ?? "")
      : undefined;
    if (
      oldest &&
      typeof oldest.harness === "string" &&
      oldest.harness &&
      typeof oldest.cwd === "string" &&
      oldest.cwd
    ) {
      for (
        let cursor = input.checkpointOffset - 1;
        cursor >= 0;
        cursor -= 1
      ) {
        const checkpoint = input.checkpoints[cursor]!;
        if (
          checkpoint.harness === oldest.harness &&
          checkpoint.cwd === oldest.cwd
        ) {
          boundary = String(checkpoint.receivedAt ?? "");
          break;
        }
      }
    }
    if (boundary !== undefined) {
      let safe = 0;
      while (
        safe < input.events.length &&
        String(input.events[safe]!.receivedAt ?? "") <= boundary
      ) {
        safe += 1;
      }
      eventCut = Math.min(eventCut, safe);
    }
  }

  return {
    checkpointCut,
    eventCut,
    nextState: {
      checkpointOffset: input.checkpointOffset - checkpointCut,
      eventOffset: input.eventOffset - eventCut,
    },
  };
}

export function retainedTail<T>(
  records: T[],
  cap: number
): { changed: boolean; records: T[] } {
  const limit = Math.max(1, Math.floor(cap));
  return records.length > limit
    ? { changed: true, records: records.slice(records.length - limit) }
    : { changed: false, records };
}

export function retainedRawLines(
  contents: string,
  cap: number
): string | undefined {
  const lines = contents.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length <= Math.max(1, Math.floor(cap))) return undefined;
  return lines.slice(lines.length - cap).join("\n") + "\n";
}

export function planTerminalEmbeddingCompaction(
  memories: AgentMemory[]
): { changed: boolean; memories: AgentMemory[] } {
  let changed = false;
  const compacted = memories.map((memory) => {
    if (
      downwardStates.has(memory.state) &&
      memory.embedding &&
      memory.embedding.length > 0
    ) {
      changed = true;
      return { ...memory, embedding: [], embeddingDim: 0 };
    }
    return memory;
  });
  return { changed, memories: compacted };
}

export function planCandidateCompaction(
  candidates: Array<Record<string, unknown>>,
  cap: number
): {
  archived: Array<Record<string, unknown>>;
  live: Array<Record<string, unknown>>;
} {
  const limit = Math.max(1, Math.floor(cap));
  if (candidates.length <= limit) return { archived: [], live: candidates };
  const ranked = candidates
    .map((row, index) => ({ row, index }))
    .sort(
      (left, right) =>
        String(right.row.extractedAt ?? "").localeCompare(
          String(left.row.extractedAt ?? "")
        ) || right.index - left.index
    );
  const archived = ranked
    .filter(({ row }, rank) => {
      if (rank < limit) return false;
      const memoryId = String(row.memoryId ?? "");
      return (
        (Boolean(memoryId) && !memoryId.startsWith("accepting-")) ||
        downwardStates.has(normalizeState(String(row.state ?? "candidate")))
      );
    })
    .map(({ row }) => row);
  if (archived.length === 0) return { archived, live: candidates };
  const archivedSet = new Set(archived);
  return {
    archived,
    live: candidates.filter((row) => !archivedSet.has(row)),
  };
}
