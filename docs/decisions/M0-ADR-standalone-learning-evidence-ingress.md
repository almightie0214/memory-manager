# MM standalone learning-evidence ingress

> 출처: 2026-07-27 사용자 결정. 상태: accepted.

## Context

MM이 특정 orchestrator의 hook 호출이나 저장소 내부 경로에 의존하면 standalone consumer가 아니다.
반대로 MM이 각 producer의 사람용 log를 직접 역파싱하면 표시 포맷, 현재 run 판별과 producer의
상태 모델까지 MM 계약으로 끌어온다. AR은 별도의 대규모 control-plane 개선을 설계 중이므로 그
미완성 schema를 여기서 추측하거나 AR 코드를 동시에 바꾸지 않는다.

## Decision

1. MM은 producer-neutral JSONL ingress schema `memory-manager.learning-evidence/v1`을 소유한다.
   한 줄은 다음 최소 envelope다.

   ```json
   {
     "schema": "memory-manager.learning-evidence/v1",
     "id": "producer-stable-id",
     "producer": "producer-name",
     "occurredAt": "2026-07-27T00:00:00.000Z",
     "project": "project-name",
     "task": "optional task label",
     "summary": "optional terminal summary",
     "evidence": {
       "producerOwnedStructuredFacts": []
     }
   }
   ```

2. `evidence` 내부 shape는 producer-owned다. MM ingress는 envelope identity, time, project와
   non-empty structured payload만 검증하고, 저장 전에 기존 secret masking과 payload cap을 적용한다.
   producer-specific semantic validation과 mapping은 해당 producer contract가 확정된 뒤 adapter가
   담당한다.
3. MM은 explicit file path만 읽는다. AR 경로, runlog 이름, 최신 run 판별 또는 polling convention을
   hardcode하지 않는다.
4. stable packet `id`는 producer namespace 안에서 유일하며 `evidence:<producer>:<id>` event
   identity가 된다. live/archive event store를 함께 확인해 같은 file 또는 at-least-once source의
   재수입을 dedup한다. extraction stream은 producer와 project로 함께 scope해 서로 다른 project의
   evidence window가 섞이지 않게 한다.
5. 유효 packet은 `LearningEvidence` raw event를 먼저, `learning_evidence_import` checkpoint를
   다음에 durable append한다. 중간 crash로 event만 남으면 같은 source 재수입이 누락 checkpoint를
   복구한다. 기존 lazy drain이 candidate를 추출하며 자동 promote하지 않는다.
6. extraction은 structured `evidence`를 primary execution evidence로, `task`와 `summary`를
   supplemental claim으로 취급하고 context pressure에서 packet을 일반 prompt/noise보다 늦게 제거한다.
7. unknown schema, malformed/empty packet, source byte/packet cap 초과는 store mutation 전에
   명시적으로 실패한다. 이것은 fail-open hook 경로가 아니라 operator가 호출하는 import 경로다.

## Consequences

- MM은 `npm run evidence-ingest -- <path.jsonl>` 또는 설치된
  `self-improvement-memory-ingest <path.jsonl>`로 독립 실행할 수 있다.
- AR의 새 journal/bundle 설계가 확정되기 전에는 AR adapter나 자동 source registration을 만들지 않는다.
- 향후 producer가 이 envelope를 직접 출력하거나, adapter가 producer bundle을 envelope로 변환할 수 있다.
- receipt/ack protocol, source discovery와 long-running watcher는 producer contract 확정 뒤 별도 결정한다.
