import { extractPointerNonces, type MemoryCheckpoint } from "./checkpoints.js";
import { normalizeKnPath } from "./knowledge.js";
import type { UsageLabelRecord } from "./label-export.js";
import type { TaskSession } from "./types.js";

export type SessionCriteria = {
  sessionId?: string;
  task?: string;
  project?: string;
  harness?: string;
};

export type InjectionWindow = {
  nonce: string;
  cwd?: string;
  sessionId?: string;
  served: string[];
};

export type InjectionSelector = {
  matches: (event: Record<string, unknown>) => boolean;
  keyed: boolean;
  requiredNonces?: Set<string>;
};

function normalizeAttributionId(id: string, caseInsensitive = false): string {
  return id.startsWith("kn:")
    ? `kn:${normalizeKnPath(id.slice(3), caseInsensitive)}`
    : id;
}

export function selectActiveSession(
  sessions: TaskSession[],
  criteria: SessionCriteria
): { session?: TaskSession; ambiguous?: boolean } {
  if (criteria.sessionId) {
    return { session: sessions.find((item) => item.id === criteria.sessionId) };
  }
  const active = sessions.filter(
    (item) =>
      item.status === "active" &&
      (criteria.project === undefined || item.project === criteria.project) &&
      (criteria.harness === undefined || item.harness === criteria.harness)
  );
  const exact = active.find((item) => item.task === criteria.task);
  if (exact) return { session: exact };
  if (
    active.length > 1 &&
    criteria.project === undefined &&
    criteria.harness === undefined
  ) {
    return { ambiguous: true };
  }
  return { session: active[0] };
}

export function planRecallRegistration(
  sessions: TaskSession[],
  memoryIds: string[],
  scope: SessionCriteria
): { sessions: TaskSession[] } | undefined {
  if (memoryIds.length === 0) return undefined;
  const selection = selectActiveSession(sessions, scope);
  if (!selection.session || selection.ambiguous) return undefined;
  const merged = [...new Set([...selection.session.recalledMemoryIds, ...memoryIds])];
  if (merged.length === selection.session.recalledMemoryIds.length) return undefined;
  return {
    sessions: sessions.map((session) =>
      session.id === selection.session!.id
        ? { ...session, recalledMemoryIds: merged }
        : { ...session }
    ),
  };
}

export function resolveInjectionSet(
  payload: Record<string, unknown>,
  checkpoint: MemoryCheckpoint,
  checkpoints: MemoryCheckpoint[],
  index: number
): InjectionSelector {
  if (typeof payload.recallPointer === "string") {
    const pointerNonces = new Set(extractPointerNonces(payload.recallPointer));
    if (pointerNonces.size > 0) {
      return {
        matches: (event) =>
          typeof event.echoNonce === "string" &&
          pointerNonces.has(event.echoNonce),
        keyed: true,
        requiredNonces: pointerNonces,
      };
    }
  }

  const stopSessionId =
    typeof payload.session_id === "string"
      ? payload.session_id
      : typeof payload.sessionId === "string"
        ? payload.sessionId
        : undefined;
  if (stopSessionId) {
    return {
      matches: (event) => event.sessionId === stopSessionId,
      keyed: true,
    };
  }

  let sinceStop: string | undefined;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const previous = checkpoints[cursor]!;
    if (previous.reason !== "hook_stop") continue;
    if (checkpoint.harness && previous.harness !== checkpoint.harness) continue;
    if (checkpoint.cwd && previous.cwd !== checkpoint.cwd) continue;
    sinceStop = previous.receivedAt;
    break;
  }
  const until = checkpoint.receivedAt;
  return {
    matches: (event) => {
      const at = String(event.receivedAt ?? "");
      if (!at) return false;
      if (until && at > until) return false;
      if (sinceStop && at <= sinceStop) return false;
      if (checkpoint.harness && event.harness !== checkpoint.harness) return false;
      if (checkpoint.cwd && event.cwd !== checkpoint.cwd) return false;
      return true;
    },
    keyed: false,
  };
}

export function collectInjectionEvidence(
  events: Record<string, unknown>[],
  matches: InjectionSelector["matches"],
  caseInsensitivePaths = false
): {
  evidenceIds: string[];
  knowledgeManifests: Array<{ cwd: string; paths: string[] }>;
  windows: InjectionWindow[];
} {
  const evidence = new Set<string>();
  const knowledgeByCwd = new Map<string, Set<string>>();
  const windows: InjectionWindow[] = [];

  for (const event of events) {
    if (event.event !== "MemoryInjection" || !matches(event)) continue;
    const cwd = typeof event.cwd === "string" ? event.cwd : undefined;
    const served: string[] = [];
    if (Array.isArray(event.injectedMemoryIds)) {
      for (const value of event.injectedMemoryIds) {
        if (typeof value !== "string") continue;
        served.push(value);
        evidence.add(value);
        if (cwd && value.startsWith("kn:")) {
          const manifest = knowledgeByCwd.get(cwd) ?? new Set<string>();
          manifest.add(
            normalizeKnPath(value.slice(3), caseInsensitivePaths)
          );
          knowledgeByCwd.set(cwd, manifest);
        }
      }
    }
    if (typeof event.echoNonce === "string") {
      windows.push({
        nonce: event.echoNonce,
        cwd,
        sessionId:
          typeof event.sessionId === "string" ? event.sessionId : undefined,
        served,
      });
    }
  }

  return {
    evidenceIds: [...evidence],
    knowledgeManifests: [...knowledgeByCwd].map(([cwd, paths]) => ({
      cwd,
      paths: [...paths],
    })),
    windows,
  };
}

export function planEchoCredit(
  evidenceIds: string[],
  payloadEcho: string[],
  fileEchoes: string[][],
  caseInsensitivePaths = false
): { creditedMemoryIds: string[]; echoedKnowledgeIds: string[] } {
  const evidence = new Set(evidenceIds);
  const union = new Set(payloadEcho);
  for (const echo of fileEchoes) {
    for (const id of echo) union.add(id);
  }
  return {
    creditedMemoryIds: [...union].filter(
      (id) => !id.startsWith("kn:") && evidence.has(id)
    ),
    echoedKnowledgeIds: [
      ...new Set(
        [...union]
          .filter((id) => id.startsWith("kn:"))
          .map((id) =>
            normalizeKnPath(id.slice(3), caseInsensitivePaths)
          )
      ),
    ],
  };
}

export function classifyKnowledgeEcho(
  manifest: string[],
  echoed: string[]
): { hits: string[]; misses: string[] } {
  const served = new Set(manifest);
  return {
    hits: [...new Set(echoed.filter((path) => served.has(path)))],
    misses: [...new Set(echoed.filter((path) => !served.has(path)))],
  };
}

export function buildUsageLabel(
  window: InjectionWindow,
  echoed: string[],
  outcome: "success" | "error" | null,
  audit: { id: string; recordedAt: string },
  caseInsensitivePaths = false
): UsageLabelRecord {
  const manifest = new Set(
    window.served.map((id) =>
      normalizeAttributionId(id, caseInsensitivePaths)
    )
  );
  const hits = new Set<string>();
  const misses = new Set<string>();
  for (const raw of echoed) {
    const id = normalizeAttributionId(raw, caseInsensitivePaths);
    if (manifest.has(id)) hits.add(id);
    else if (id.startsWith("kn:")) misses.add(id);
  }
  return {
    id: audit.id,
    nonce: window.nonce,
    sessionId: window.sessionId,
    cwd: window.cwd,
    servedIds: window.served,
    echoedIds: echoed,
    hits: [...hits],
    misses: [...misses],
    outcome,
    recordedAt: audit.recordedAt,
  };
}
