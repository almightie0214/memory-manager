---
summary: AR review recall은 MM 후보 생성과 Igor 전달이 별도 경계다 — context pointer 생성만으로 전달을 판정하지 말고 AR stdout parser 결과를 측정해야 한다.
tags: [recall, auto-relay, igor, evaluation]
---
# AR review recall의 후보와 실제 전달 경계

> 출처: MM-AR recall relevance Phase 1 baseline. 결론: `MemoryInjection` binding은 context 파일
> 생성을 증명할 뿐, AR review worker가 그 내용을 받았다는 증거가 아니다.

## TL;DR

AR의 `review_workflow`는 MM stdout에서 `mm-knowledge-served:` 줄을 제거한 뒤 남은 텍스트에
직접 나타난 `docs/knowledge/*.md` 경로만 추출한다. MM이 출력하는 `Memory context: <path>`
pointer를 이 경로에서 역참조하지 않으므로, context 파일 안에 후보가 있어도 review용 Igor에게
전달된 repo knowledge는 0건일 수 있다.

## 검증에서 분리할 것

- `candidate`: MM의 `serveRecall`이 고른 personal memory와 repo knowledge.
- `delivered`: 실제 `emitRecallInjection` stdout을 AR parser 규칙으로 해석해 얻은 순서 있는
  repo-knowledge 경로. relevance judge와 전달률은 이 집합을 기준으로 한다.
- AR parser의 수용 한도는 16개이고, 현재 MM production ranking 기본치는 knowledge 5개다.
  평가기가 사후에 5개로 자르면 production의 과다 전달 회귀를 숨긴다.
- `knowledge_pointer_delivery_rate`는 전달된 전체 경로 수가 아니라
  `delivered ∩ candidate`를 candidate 수로 나눠야 한다. 추가 잡음 경로는 별도로
  `delivered_knowledge_result_count`와 judge 입력에 남긴다.

## Phase 1 관찰

동결된 AR review query 48건에서 MM candidate는 매번 10건(personal 5 + knowledge 5)이었지만,
현재 stdout 계약으로 Igor에게 전달된 knowledge pointer는 0건이었다. candidate 단계의 명시
경로 recall은 62.5%였으므로 ranking 개선보다 전달 경계 복구가 먼저다.

별도 경로인 Igor의 direct MCP `recall`과 비활성화된 worker-initial recall은 이 baseline에 섞지
않았다.

## 후속 구현 단서

MM 쪽에서 고칠 때는 기존 pointer와 fail-open 순서를 유지하면서, 최대 served knowledge만 담은
별도 additive 줄(예: `mm-knowledge-paths: kn:docs/knowledge/a.md, ...`)을 출력하는 방식이 가장
작다. 경로를 `mm-knowledge-served:`와 같은 줄에 붙이면 AR가 marker 줄 전체를 제거하므로
전달되지 않는다.
