---
summary: Adding a {mtimeMs,size} stat short-circuit to an evidence-preserving index only engages if unchanged docs also get the metadata written back — a separate, hash-guarded, drift-only persist.
tags: [knowledge-index, stat-cache, rmw]
---
# stat 短絡 필드는 unchanged doc에도 write-back 해야 산다

> 출처: A4-T05 (docs/plans/2026-07-04-audit-milestones.md §A4). 결론: read-skip 캐시 필드를
> "임베드할 때만" 저장하면, 변하지 않은 doc은 그 필드를 영원히 못 얻어 short-circuit이 죽는다.

## TL;DR

`indexRepoKnowledge`에 `{mtimeMs, size}` stat 短絡을 넣을 때, 그 필드를 **embed persist에서만**
저장하면 안 된다. 이미 뱅킹돼 재임베드되지 않는 doc(= 정상 상태의 대다수)은 필드를 영영 못 얻어
매 프롬프트마다 full read+sha256을 반복한다 — 캐시가 dead다. 변하지 않은(non-pending) doc이라도
**stat 값이 인덱스와 다르면(부재 포함) 메타데이터만 write-back하는 별도 persist**가 있어야
short-circuit이 다음 콜부터 engage한다.

## 본문

- **왜 별도 write-back인가.** legacy 인덱스(필드 도입 전) 항목과, content는 그대로인데 mtime만
  바뀐 경우(git checkout/status가 흔히 그렇게 만든다)는 hash가 같아 `pending`이 아니다 →
  embed persist를 안 탄다 → 필드가 저장될 자리가 없다. drift(부재 또는 불일치)일 때만 1회
  batched write하면 첫 콜에 마이그레이션되고 이후엔 stat 일치로 write가 0이 된다(steady-state
  churn 없음).
- **write-back은 hash-guard 필수.** 이 인덱스는 lock-guarded RMW(`store.updateKnowledgeIndex`)이고
  `mutate`는 **locked snapshot**을 다시 필터한다. 메타데이터 stamp를 무조건 하면, 내 pre-lock
  stat과 락 사이에 다른 writer가 새 content로 재임베드(hash 갱신)한 항목에 **stale (mtimeMs,size)**를
  덮어써 그 항목의 short-circuit을 한 사이클 무력화한다(content는 snapshot spread라 안 깨짐,
  self-heal됨). `doc.hash === scanned.hash`일 때만 stamp하면 이 창이 사라진다.
- **evidence 카운터 보존과 대칭.** 같은 태스크의 형제 수정: per-doc read/stat 실패(EBUSY·EISDIR 등)는
  삭제가 아니므로 `readFailed`로 추적해 eviction 필터에서 제외한다 — readdir에서 진짜 사라진
  경로만 evict한다(readdir ENOENT fail-open 규칙과 대칭). useCount/missCount는 재생성 불가
  evidence라 transient 실패로 지우면 영구 소실이다.
- **테스트에서 non-ENOENT readFile 실패 주입.** doc을 **디렉터리로 shadow**(`mkdir alpha.md`)하면
  readFile이 EISDIR로 던져 삭제(ENOENT)와 구분되는 transient 실패를 결정적으로 재현한다 —
  Ollama 없이 카운터 보존을 검증할 수 있다.
