---
summary: A read-normalizer that preserves unknown fields via `...raw` must not discriminate its success/reject union on a field name that could occur in stored data (e.g. `"reason" in result`) — a stored row carrying that stray key gets misrouted to quarantine; discriminate on a field the success arm is guaranteed to have (`"id" in result`).
tags: [store, parser-defense, read-normalize]
---
# spread 보존 normalizer의 union 판별자는 데이터와 충돌 불가능해야 한다

> 출처: R18-T06 (설계 `docs/plans/2026-07-10-001-...md` §P6). `normalizeStoredMemory`를
> `AgentMemory | { reason: string }`으로 바꾸면서 자가리뷰에서 잡은 결함.

## TL;DR

modern-row branch는 `...raw` spread로 미지의 필드를 **보존**한다. 그래서 rejection을
`"reason" in result`로 판별하면, 디스크 row에 우연히 `reason` 키가 있을 때 **유효 row가
quarantine으로 오분류**된다 — rejection 마커로 고른 필드명이 데이터 네임스페이스와 겹치기
때문이다. 반대로 success arm이 **보장**하는 필드(`id` — 없으면 애초에 reject됨)로
`"id" in result`를 판별하면 충돌이 구조적으로 불가능하다.

## 일반화

- 패턴: `raw`를 넓게 신뢰(spread)하는 normalizer + 실패 sentinel 객체의 union 반환.
  이 코드베이스의 read-normalizer 3형제(`normalizeStoredMemory`/`Session`/`Candidate`)처럼
  caller가 `in`으로 갈라 처리할 때 항상 해당된다.
- 규칙: **판별 키는 실패 arm이 아니라 성공 arm에서 고른다.** 실패 arm의 키는 "저장 데이터에
  절대 없을 것"을 증명해야 하지만(불가능에 가깝다), 성공 arm의 필수 키(id 등)는 normalizer가
  이미 검증해 보장한다.
- 형제 교훈: [[normalize-before-oneof-needs-safe-fallback]] — 정규화기의 fallback 값 선택이
  안전을 결정하듯, union 판별자 선택도 안전을 결정한다.
