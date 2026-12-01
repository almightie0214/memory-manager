---
summary: Replacing a source-of-truth JSONL's atomicWrite full-rewrite with a one-line appendFile silently drops A2-T02's fsync/dir-fsync power-loss durability AND stops rebuilding derived sidecars — keep the fsync (open "a" + handle.sync + dir-fsync on create) and route promotion through the full writeMemories sidecar rebuild, never a partial sidecar append.
tags: [store, durability, crash-safety]
---
# JSONL append 단순화: fsync와 sidecar 재작성을 함께 지켜라

> 출처: A7-T02 (설계 docs/plans/2026-07-04-audit-milestones.md §A7). 결론: memories.jsonl/sessions.jsonl의 append-per-record를 한 줄 appendFile로 줄일 때, atomicWrite가 갖던 내구성과 sidecar 일관성을 그냥 버리면 두 개의 조용한 회귀가 생긴다.

## TL;DR

`appendMemory`/`appendSession`을 "전체 읽기 + dup 체크 + atomicWrite 전체 재작성" → "한 줄 appendFile"로 단순화하는 건 맞다(랜덤 UUID id라 dup 가드는 못 걸리고, `list()`가 읽을 때 재정렬, `writeMemories`가 rewrite 때 dedupe). **하지만 두 가지를 함께 보존해야 한다:**

1. **내구성(fsync).** `atomicWrite`는 A2-T02에서 `handle.sync()` + `memoryPath`/`pipelineStatePath`에 한해 `fsyncDir(dirname)`를 붙여 **power-loss 안전**을 만들었다. 순수 `appendFile`은 둘 다 없어, tool이 `remember()` 성공을 반환한 뒤 전원 유실 시 방금 커밋한 memory가 사라진다 — memories.jsonl은 cross-project 정본이라 data-loss-prevention·crash-safety(AGENTS.md 하드 불변) 위반. 해법: `open(path,"a")` → `writeFile` → `handle.sync()` → close, 그리고 **이 호출이 파일을 새로 만든 경우에만** `fsyncDir`(기존 파일에 append는 dir 엔트리를 안 바꾸므로 불필요). 이게 `appendLineSynced`다. `appendRawEvent`는 fsync 없는 `appendFile`을 쓰지만, raw event는 advisory 큐라 정본 store와 내구성 요구가 다르다 — 정본에는 fsync를 남긴다.

2. **derived sidecar 일관성.** `writeMemories`/옛 `appendMemory`는 매번 `writePromotedSidecar(전체)`로 promoted-only sidecar를 **통째로 재작성**해 self-healing이었다. 한 줄 append로 바꾸면서 "promoted면 sidecar에도 한 줄 append" 같은 부분 갱신을 넣으면, sidecar가 stale/누락(그 crash window)일 때 **fresh-mtime의 불완전한 sidecar**를 남겨 `listPromoted`가 다른 promoted memory를 조용히 recall에서 떨군다. 실제로는 `MemoryInput.state`가 `candidate|validated`뿐(types.ts trust invariant 1)이라 `appendMemory`는 promoted를 만들 수 없다 → sidecar 분기는 **도달 불가 dead code**다. 그래서 분기를 아예 제거하고, 승격은 `transitionMemory → writeMemories`(전체 sidecar 재작성)로만 흐르게 둔다. 미래에 create-as-promoted 경로가 생겨도 partial append가 아니라 그 전체 재작성을 타야 한다.

3. **mtime만으로 crash window를 닫을 수 없다.** source와 sidecar가 같은 filesystem tick 안에
   기록되면 source rewrite 뒤 sidecar rewrite 전에 죽어도 이전 sidecar의 `mtime >= source mtime`가
   성립할 수 있다. `writeMemories`는 source보다 먼저 generation marker를 `pending`으로 쓰고,
   sidecar까지 성공한 뒤 같은 generation을 `committed`로 바꾼다. Recall은 `committed` marker와
   freshness가 모두 맞을 때만 sidecar를 신뢰한다. Lock-free reader는 marker를 sidecar read 전후로
   두 번 읽어 generation이 그대로인지도 확인해야 한다. 그렇지 않으면 old `committed`를 먼저 읽고
   concurrent source rewrite 뒤 같은-tick old sidecar를 반환하는 TOCTOU가 남는다. Sidecar write가
   실패하면 marker를 `pending`으로 남겨 다음 recall이 source of truth로 fallback하게 한다.

## 검증

`verify-offline.mjs`에 `store.exportGraph`를 카운트-래핑해 `finishTask`(learned 지정)가 그래프를 **정확히 1회** export하는지(= `remember`의 export 1회를 재사용, 옛 코드는 remember + finishTask로 2회)와, 저장된 memory 행에 `repoNotePath`가 append 전에 박혀 있는지를 단언한다. 통합 게이트(`npm run verify`)와 offline 게이트 모두 green.
