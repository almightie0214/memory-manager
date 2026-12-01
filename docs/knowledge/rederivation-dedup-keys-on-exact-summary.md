---
summary: Re-derivation dedup must key on an IDENTICAL summary (not high cosine alone) so a genuinely reworded contradiction still reaches the conflict gate — embeddings cannot separate a reword from a negation; and the conflict/dedup gates must be limited to validated/promoted rows so terminal (superseded) and unvetted (candidate) memories never block a new candidate.
tags: [extraction, idempotency, conflict-gate, embeddings]
---
# Re-derivation dedup keys on exact summary, not cosine alone

> 출처: A2-T05 (설계 `docs/plans/2026-07-04-audit-milestones.md` §A2). 결론: 재추출 후보의 멱등 흡수는 summary 동일 + high cosine으로만 하고, 살짝 reworded된 후보는 conflict 게이트로 보낸다.

## TL;DR
- **dedup = same state-eligible memory + `summary` 정규화 동일 + cosine ≥ 0.85.** cosine만으로 duplicate를 판정하면 안 된다.
- **eligible = `validated`/`promoted`만.** `deprecated`·`superseded`(터미널)·`candidate`(미검증) 행은 conflict/dedup 어느 쪽에도 참여시키지 않는다.

## 본문
`extractFromCheckpoint` 루프는 retryable 실패 후 offset reset으로 **같은 창을 재드레인**한다. 재추출 후보가 기존 memory와 멱등하게 흡수되지 않으면:
- summary 동일 후보 → 기존 conflict 게이트(`memory.summary !== summary`)를 그냥 통과 → 중복 validated memory 생성.
- summary가 살짝 다른 후보 → cosine 높음+summary 다름 → conflict로 잡혀 원본을 `contradicted`로 오염.

**왜 cosine만으로 duplicate 처리하지 않나.** 임베딩은 "reword(같은 뜻 다른 표현)"와 "negation(반대 주장)"을 안전하게 구분하지 못한다 — "X는 참" vs "X는 거짓"은 lexically 거의 동일해 cosine이 매우 높다. 그래서 high-cosine 단독을 duplicate로 보면 정당한 정정(Q5 contradiction)을 삼켜버린다. 보수적으로 **summary가 literal로 같을 때만** duplicate로 흡수하고, summary가 다르면(재추출이 실제로 다른 문장을 냈으면) conflict 게이트로 보낸다. 실제 재드레인은 `think:false`로 대체로 동일 summary를 재생성하므로 이 gate가 재드레인 케이스를 흡수한다.

**eligible state를 validated/promoted로 좁힌 이유.** 이전 게이트는 `state !== "deprecated"`만 걸어, 터미널 `superseded`와 memories.jsonl에 남은 `candidate`-state(remember 기본 state는 candidate) 행이 새 후보를 **영구 차단**했다. conflict/dedup 모두 검증된 live 기억(validated/promoted)만 상대로 판정하면 두 구멍이 함께 막힌다.

## 검증 함정
`scripts/verify.mjs`의 "weak evidence and conflicts remain candidates" 테스트는 `remember(...)`를 state 없이 호출해 **candidate-state** "existing memory"로 conflict 차단을 기대하고 있었다 — 그 자체가 이 finding이 지목한 버그였다. eligible을 validated/promoted로 좁히면 이 시드를 `state: "validated"`로 정정해야 테스트 의도(vetted 기억에 대한 conflict 차단)가 보존된다.
