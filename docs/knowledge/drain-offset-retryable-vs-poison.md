---
summary: Lazy-drain progress offsets must advance on success + poison failures but NOT on retryable (Ollama-unreachable) failures, or a drain that runs before Ollama is up permanently loses that window's candidates.
tags: [memory-pipeline, drain, ollama, error-handling]
---
# Drain offset advancement: retryable vs poison failures

> 출처: R4-T04 (설계 `docs/design/R4-memory-pipeline-retrieval.md` §P6). 결론: at-most-once로
> "모든 실패에 offset 전진"은 흔한 transient(서버 미기동)에서 데이터 유실, "어떤 실패에도 미전진"은
> poison marker에서 head-of-line block. 둘 사이를 `OllamaError.retryable`로 가른다.

## TL;DR

`drainPending()`은 checkpoint/이벤트 offset을 `pipeline-state.json`에 저장해 이미 처리한 marker를
건너뛴다. offset 전진 규칙:

- **성공 → 전진.**
- **poison 실패(non-ok HTTP(404 제외), unparseable/envelope-anomaly JSON, timeout) → 전진.** 재시도해도
  안 고쳐지므로 그 marker에 영구히 막히면 안 된다.
- **retryable 실패(Ollama 데몬 자체에 연결 불가, **또는 404 = 모델/엔드포인트 부재 "try pulling"**) → 미전진.**
  다음 drain에서 재시도한다. 404는 fresh install에서 모델을 pull하기 전의 복구 가능한 환경 상태이므로
  poison으로 폐기하면 그 사이 모든 창이 영구 유실된다(A3-T02).

## 본문

- 함정: `start_task`가 Ollama가 뜨기 전에 drain을 돌리는 경우가 흔하다. 이때 추출은 연결 실패로
  깨진다. offset을 무조건 전진시키면 그 window의 후보가 **영구히** 유실된다(재시도 없음). 반대로
  어떤 실패에도 전진하지 않으면, 모델이 없거나 응답이 깨진 poison marker 하나가 파이프라인 전체를
  영원히 막는다(head-of-line block).
- 판별은 코드에서 하지 말고 **에러 원천**에서 한다. `OllamaError`에 `retryable` 플래그를 두고,
  `postJson`의 fetch-throw(연결 불가)와 **404(모델/엔드포인트 부재)**에서 `retryable=true`로 던진다.
  그 외 non-ok status·no-embedding·invalid-JSON·envelope-anomaly(문자열 `response` 필드 부재)·timeout은
  기본 `false`(poison). `extractFromCheckpoint`/`scanCorrection`은
  `error instanceof OllamaError && error.retryable`일 때만 "retry" 신호를 반환하고, `runDrain`은
  그 index에서 loop를 멈춰 offset을 그대로 둔다.
- timeout을 poison(전진)으로 둔 이유: 만성적으로 느린 모델에서 무한 재시도(head-of-line)를 피하려는
  보수적 선택. "서버 미기동"이라는 리뷰가 지목한 명확한 transient만 retryable로 좁혔다.
- 404 tradeoff(A3-T02, 의도적): 잘못된/삭제된 모델명 같은 *영구* config 오류도 404라 head-of-line
  block으로 큐 전체를 막는다. 이를 감수하는 이유는, 전진(poison)으로 두면 모델을 pull하기 전 fresh
  install의 **모든 창**을 영구 유실하기 때문이다 — 유실보다 "모델을 깔면 재개되는 정지"가 낫다. 운영
  가시성("nothing pending" vs "Ollama down / drain lock held")은 A3-T03의 process_pending 정직
  보고가 채운다. retry-count ceiling 같은 poison 재전환은 그 데이터 유실을 되살리므로 넣지 않는다.
- 부수 규칙(같은 함수): checkpoint window는 checkpoint의 harness+cwd로 필터한다. 필터가 window를
  통째로 비웠을 때의 처리는 checkpoint가 cwd를 가졌는지로 갈린다(R5-T01/F1):
  - **cwd 있음 → 추출 skip(poison advance + candidate-errors 로그).** project는 `checkpoint.cwd`에서
    derive되므로, 빈 window에서 time-bounded window로 fallback하면 dataDir을 공유하는 *다른* repo의
    이벤트(예: hook 없는 repo B가 `finish_task(repoDir=B)`로 drain하는데 live 이벤트는 repo A 것)를
    추출해 `project=B`로 오귀속한다. R4 §Acceptance "extraction never attributes a memory to the wrong
    project" 위반이므로 fallback 대신 그 marker를 건너뛴다.
  - **cwd 없음 → time-bounded window로 fallback.** project를 pin하지 않은 marker이므로 오귀속 위험이
    없고, 추출을 통째로 떨구지 않으려는 원래 취지가 유지된다.
  hook 경로는 트리거 이벤트가 항상 checkpoint의 harness+cwd를 공유하므로 애초에 scoping이 비지 않는다.
- 별개 결합: offset은 파일 line 절대 count다. C4 rotation(`hook-events.jsonl`/`checkpoints.jsonl`
  archive)이 생기면 rotate한 줄 수만큼 offset을 **감산**해야 한다(코드 site에 ponytail 주석으로 표시).
