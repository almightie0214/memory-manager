---
summary: Diff-derived recall query의 broad token overlap bonus는 surface token을 과대평가해 judge gain은 0.1에 그치고 irrelevant pointer를 1.8→2.0으로 늘렸다 — exact path pin과 confidence gap처럼 구조화된 신호를 우선한다.
tags: [recall, relevance, ranking, evaluation]
---
# Broad diff-token overlap은 repo-knowledge recall을 쉽게 과적합한다

> 출처: MM-AR recall relevance Phase 2. 결론: diff 전체의 lexical overlap을 generic
> reranking signal로 쓰지 않는다.

## 관찰

고정된 AR review query 48건에서 knowledge filename·summary와 query token overlap에 최대
0.05 bonus를 주는 실험은 mean relevance를 3.3에서 3.4로만 올렸다. 사전 등록한 keep 기준
`+0.2`를 넘지 못했고, mean irrelevant pointer는 1.8에서 2.0으로 늘었으며 evaluation도
느려졌다. 구현과 테스트는 전부 revert했다.

AR query에는 실제 intent뿐 아니라 큰 diff의 파일명, hunk header, 반복되는 구조 토큰이 섞인다.
따라서 broad overlap은 “필요한 지식”보다 “diff 표면에 자주 나타난 말”을 보상하기 쉽다.

## 재사용할 판단

- query가 직접 쓴 exact `docs/knowledge/*.md` path는 강한 구조화 신호로 pin한다.
- 결과 cardinality는 score-sorted semantic tail의 confidence gap처럼 ranking 내부 증거로 줄인다.
- lexical signal을 다시 시험한다면 changed-file stem처럼 범위를 좁히고, held-out corpus에서
  irrelevant count와 latency를 함께 gate한다.
