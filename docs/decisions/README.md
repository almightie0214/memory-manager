# docs/decisions/ — ADR (Architecture Decision Record)

> 결정-기록의 **두 위치 중 하나**다. 나머지 하나는 [docs/knowledge/](../knowledge/README.md).
> markdown = source of truth.

## 여기에 쓰는 것

**설계·아키텍처·인터페이스·데이터모델에 영향을 주는 결정.** 이 결정은 미래의 태스크가
읽고 따라야 하는 *계약*이 된다 — 그래서 know-how가 아니라 ADR이다.

판단 기준 (하나라도 해당하면 ADR):

- **설계/아키텍처** — 책임 분리, control plane 경계, 모듈 구조, 마일스톤 범위가 바뀐다.
- **인터페이스** — 공개 함수 시그니처, CLI 플래그, 프롬프트/선언 토큰(`success`/`error` 등),
  파일 포맷, 큐 스키마가 바뀐다.
- **데이터모델** — `TASKS.md`/`CURRENT_STATE.md`/`.relay/*` 등 relay가 파싱하는 구조,
  또는 영속 데이터의 모양/제약이 바뀐다.

그 외(특정 위치에 묶이지 않는 know-how·시운전 결과·국소 판단 메모)는 ADR이 아니라
[docs/knowledge/](../knowledge/README.md)로 간다.

## 파일 이름

```
docs/decisions/<task_no>-ADR-<slug>.md
```

- `<task_no>` — 결정을 낳은 태스크 id. 예: `M2-T04`. (없으면 `M0` 등 가장 가까운 마일스톤.)
- `<slug>` — kebab-case 한두 단어 요약. 예: `decision-record-locations`.
- 예: `docs/decisions/M2-T04-ADR-decision-record-locations.md`.

## 권장 형식 (가벼움 유지)

```markdown
# <한 줄 제목>

> 출처: <task_no> (설계 <링크>). 상태: accepted | superseded by <파일>.

## Context
무엇이 결정을 강제했나.

## Decision
무엇으로 정했나. **계약으로 읽힐 문장**으로.

## Consequences
이 결정이 강제/허용/금지하는 것. 관련 ADR·knowledge 링크.
```

## 분류 규칙

worker 단계의 결정-기록은 다음 한 줄로 축소한다:

> **best judgement로 결정하되, 결정은 반드시 `docs/decisions/`(설계 영향) 또는
> `docs/knowledge/`(그 외) 중 한 곳에 기록한다. 미루기·포기 없음.**

- **애매하면 둘 중 어디?** — "미래 태스크가 *따라야 하는가*"를 물어라. 그렇다 → ADR. 아니라
  단지 *알아두면 좋은가* → knowledge.
- **Scope Expansion**(현재 태스크에 불필요)은 ADR도 knowledge도 아니라 backlog 후보다 —
  현재 태스크에 섞지 말 것. backlog 위치가 아직 없으면 knowledge에 한 줄로 남기고 넘어간다
  (미루기 아님 — 기록은 한다).
- **Design Contradiction**은 사람 에스컬레이션이 필요할 수 있다 — 안전한 판단이 안 서면
  멈추고 `error: <사유>`로 선언한다.

기록하지 않고 내린 best judgement는 design drift를 만든다. 그래서 "어디에 쓸지 모르겠다"는
**기록을 건너뛸 이유가 아니다** — 둘 중 더 그럴듯한 쪽에 쓰면 된다.
