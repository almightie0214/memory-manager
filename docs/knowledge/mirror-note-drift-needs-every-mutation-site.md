---
summary: "State transitions rewrite mirror notes" undersells the invariant — Obsidian/repo mirror frontmatter (state/usefulness/archiveCandidate) only stops drifting if EVERY store-record field-mutation site refreshes the mirror, not just transitionMemory; and the refresh must run outside withLock.
tags: [store, integrations, mirror, obsidian, concurrency]
---
# Mirror-note drift is fixed at every field-mutation site, not just "state transitions"

> 출처: R4-T06 (설계 `docs/design/R4-memory-pipeline-retrieval.md` §Q4). 결론: Q4의 "state
> transitions rewrite the mirror notes" 문구는 실제 보장(mirror frontmatter 3필드가 절대 drift
> 안 함)보다 좁다 — usefulness·archiveCandidate는 transition 밖에서도 바뀐다.

## TL;DR

Obsidian/repo mirror note frontmatter는 `state`·`usefulness`·`archiveCandidate` 세 필드를 박는다.
"drift 차단"을 하려면 이 세 필드를 **바꾸는 모든 store-record 변이 지점**이 mirror를 다시 써야 한다.
`transitionMemory`(state)만 고치면 usefulness/archiveCandidate는 계속 drift한다.

## 본문

- 세 필드를 변이하는 지점은 네 곳이다(store.ts):
  - `transitionMemory` — `state`.
  - `markSuccessfulUse` — `usefulness`++, `archiveCandidate` clear.
  - `scanCorrection` — `state`(하향)·`archiveCandidate`(corrected/ambiguous).
  - `markContradictedMemories`(→ `extractFromCheckpoint`) — `archiveCandidate`(contradicted).
  네 곳 모두 persist 직후 `refreshMirrors([변이된 memory들])`을 호출해야 불변식이 성립한다.
  단, `candidate.state = "validated"`(candidates.jsonl의 `MemoryCandidate`)는 mirror note가 없으므로
  제외한다. 새로 만드는 memory는 `remember()`가 자기 mirror를 이미 쓴다.
- **refresh는 `withLock` 밖에서.** `MemoryStore.withLock`은 non-reentrant다
  ([[reads-inside-withlock-forbid-reentrant-writes]]). mirror refresh의 에러 로깅이 `withLock`을 다시
  잡으므로, refresh는 반드시 lock을 놓은 뒤(즉 persist가 끝난 뒤) 호출한다. `rewriteMirrorNotes`
  자체는 외부 경로 IO만 하고 store 파일을 읽지 않으므로 lock과 무관하지만, 규칙은 "persist 후 refresh".
- **mirror는 advisory, store jsonl이 source of truth.** mirror write 실패는 `candidate-errors.jsonl`에
  로깅하고 삼킨다 — 이미 커밋된 store 상태를 롤백하지 않는다. repo note는 dir가 사라졌을 수 있으니
  write 전에 `mkdir(dirname)`으로 복구해서, 사라진 dir가 "조용한 ENOENT"가 아니라 "재생성된 note"가
  되게 한다.
- **경로 결정성은 두 미러가 비대칭이다(A4-T09).** repo note는 생성 시 `repoNotePath`를 store record에
  **저장**하고 `rewriteMirrorNotes`가 그 경로를 그대로 재사용하므로 파일명 규칙이 바뀌어도 항상 원본을
  덮어쓴다. Obsidian note는 경로를 저장하지 않고 매 refresh마다 `mirrorFilename`(slug+id
  disambiguator)으로 **재계산**한다 — 정상 refresh엔 안정적이지만 파일명 스킴을 바꾸면(예: A4-T09의
  slug 한글 보존 + `id.slice(-6)`) 옛 이름의 기존 Obsidian note가 orphan된다. 미러는 advisory라
  이는 데이터 유실이 아니라 stale drift이며 store가 새 note를 재파생하지만, 파일명을 건드리는 태스크는
  이 일회성 orphan을 인지해야 한다. 회귀 가드(`verify-offline.mjs` Q4)는 미러 파일명을 하드코딩하므로
  파일명 규칙 변경 시 함께 갱신한다([[verify-scripts-are-hub-write-set]]).
- 회귀 가드: `verify:offline`의 "state transitions rewrite mirror note frontmatter (Q4)"는 seed에
  `usefulness:5, archiveCandidate:true`를 넣고 stale mirror를 미리 써둔 뒤 transition 후 세 필드가
  모두 갱신되는지 본다 — 공유 헬퍼 `refreshMirrors`가 세 필드를 source에서 그대로 쓰는지 증명한다.
