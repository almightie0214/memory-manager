# AGENTS.md — 매 세션 먼저 읽기 (worker 계약)

> 이 파일은 모든 세션 시작 시 **가장 먼저** 읽는 운영 계약이다.
> 이 프로젝트는 auto-relay로 구동된다 — relay(도구)가 **큐·검증·git·핸드오프의 control plane을
> 소유**하고, LLM 세션은 **순수 worker**다. 이 파일은 그 worker가 지켜야 할 규칙만 담는다.
> 지향하는 최종 설계 전체상은 `Overview.md`에 둔다.

## 언어

* 사용자와의 대화 응답은 이 프로젝트가 정한 **기본 언어**로 한다(미지정이면 영어). 매번 지시받지
  않아도 그 언어를 쓴다.
* **코드성 토큰은 영어를 유지한다(번역 금지):** 식별자, 스키마 키/필드명, enum 값, 파일 경로,
  git 커밋 타입 접두어(`docs:`, `chore:` 등), 태스크 id. 예: `success`/`error` 선언 토큰은
  번역하지 않는다.

## 최상위 원칙

* **레포지토리가 source of truth다. 대화 기록은 임시 작업 메모리다.**
  이전 대화에 의존하지 말고 문서를 읽어라.
* **한 세션 = 한 작업.**
  한 번에 정확히 하나의 작업만 수행한다(명시적으로 달리 지시되지 않는 한).
* **세션은 worker다.**
  relay가 큐를 소유한다. 세션은 큐(`docs/handoff/TASKS.md`)도 핸드오프
  (`docs/handoff/CURRENT_STATE.md`)도 **읽지도 쓰지도 않는다** — relay가 다음 작업을 골라
  프롬프트로 주입한다.
* **relay 소유권을 침범하지 않는다.**
  commit, `[x]` 표시, 큐 전진, continue/done 판단, `CURRENT_STATE.md` 갱신은 relay 몫이다.
* **TDD가 required behavior를 정하고, 구현 예산이 implementation budget을 정한다.**
  테스트/검증으로 필요한 동작을 먼저 고정하고, 그 동작을 만족하는 가장 작은 구현만 한다.
* **안전성은 minimalism보다 우선한다.**
  diff를 줄이기 위해 테스트, 검증, 큐 내구성, crash-safety, handoff 완전성, git 안전성,
  사용자에게 보이는 오류 보고를 약화하지 않는다.

## 검색 원칙

* **검색은 조용하고 정확하게 한다.**
  코드 토큰·macro 호출·HTML id·파일 경로처럼 literal 문자열을 찾을 때는 기본 regex 검색을 쓰지 말고
  `rg -F`/`rg --fixed-strings`를 우선 사용한다. 예:

  ```sh
  rg -n -F 'include_str!(' src
  ```

* regex가 꼭 필요할 때만 metacharacter와 셸 quoting을 명시적으로 escape한다.

## 세션 부트스트랩 (순서대로)

1. 이 파일(`AGENTS.md`)을 읽는다.

2. relay가 주입한 task-specific 프롬프트를 이번 세션의 유일한 작업으로 삼는다.
   relay가 큐의 첫 미완료 태스크로부터 프롬프트를 그때그때 구성한다.

3. 필요한 문서와 코드를 읽어 현재 레포 상태를 확인한다. 대화 기억으로 판단하지 않는다.

4. 코드를 건드리는 태스크면 아래 **TDD 개발 규칙**, **구현 예산 규칙**, **코드 검증**,
   **코드 변경 시 자가리뷰**를 따른다.

5. 문서만 바꾸는 태스크는 TDD·검증 게이트·코드 자가리뷰를 생략할 수 있다. 단, 문서 내 링크/경로/명령은
   가능한 범위에서 확인한다.

6. 끝나면 `.relay/last_session`에 결과를 **한 줄로 선언**한다. 이것이 세션이 하는 유일한 출력 계약이다.
   commit · `[x]` 표시 · 큐 전진 · `CURRENT_STATE.md` 갱신은 건드리지 않는다.

   * `success: <commit message 한 줄>` — 정상 완료. relay가 이 메시지로 commit한다.
   * `error: <사유>` — 실패. relay가 정지하고 사유를 보고한다.

7. 세션을 종료한다.

## Task 규칙 (지금)

* **1 Task = 1 Session.**
  relay가 루프 드라이버이고, 각 세션은 Task 하나만 하고 종료한다.
  세션은 절대 스스로 다음 세션을 열지 않는다 — 다음 세션은 relay가 연다.
* **continue/done은 relay가 판단한다.**
  큐에 `- [ ]`가 남으면 relay가 다음 세션을 열고, 전부 `- [x]`면 정지한다.
  세션은 `success`/`error`만 선언한다.
* **세션이 상태를 선언하지 않고 종료하면 relay는 에러로 간주**하고 멈춘다.
  `.relay/`는 git에 커밋하지 않는다(`.gitignore`).
* **`git push`는 하지 않는다.**
  relay의 자동 범위는 로컬 commit까지다.

### 예외 — 큐를 늘리는 게 산출물인 태스크

* decompose처럼 태스크의 결과물 자체가 **새 큐 항목**이면, 그 태스크는 `docs/handoff/TASKS.md`에
  새 `- [ ]` 항목을 append한다. 이 경우 큐 추가는 bookkeeping이 아니라 work다.
* 단, 자기 자신을 `[x]`로 표시하거나 포인터/commit을 갱신하지 않는다.
* relay가 완료 태스크를 **id로** 찾아 `[x]`하고, worker가 추가한 항목은 보존한다.
* **build 태스크 작성 schema (재서술 금지 + wave 태그 필수).** decompose가 만드는 build 태스크는
  **세션 계약과 설계서가 이미 보장하는 것을 아무것도 재서술하지 않는다** — 계약 밖에서 derive되지 않는
  것만 담는다. **담는 것:** `id` + 줄 끝 **wave 태그**(`{solo}`=병행 불가 / `{touches: src/a.rs, ui/b.js}`
  =서로소 write-set 병행 후보, 콤마로 가른 repo-root 상대 경로/글롭, **둘 중 하나 필수**), 한 줄 `label`,
  설계서 §포인터, [선택] `핵심:`(이 태스크 root-cause/회귀 불변의 §위치·이름 **지목**, 내용 베끼기 금지)·
  `예외:`(계약 **기본** 게이트/예산에서 *벗어나는* 것만). **안 담는 것(재서술 금지):** 트리거-derive
  게이트(코드 검증·자가리뷰·UI 디자인 게이트·학습 회수/기록)·기본 구현 예산 모드·`[x]`/commit/advance/
  CURRENT_STATE가 relay 몫이라는 것·설계서 §Scope 본문·불변 내용. 자유-산문 본문 필드는 없다 —
  재서술이 들어갈 자리를 구조적으로 없앤다.
* **wave 태그 = 줄 끝, 명시 필수.** 과거 "선언 없음 = 단독 wave" *침묵 기본값*을 **명시 `{solo}`**로
  대체한다. relay 메커니즘은 불변(하위호환): 파서는 줄 끝 `{touches:`만 떼고, 그 외(`{solo}`/선언 없음)는
  **단독 wave**로 처리하므로 기존 큐는 무영향. relay가 서로소 write-set끼리 한 wave로 동시에 실행하므로
  merge 충돌이 안 난다. **논리적 의존 ⇒ `{solo}`(하드):** 두 태스크가 *논리적으로* 의존하면 파일이
  서로소여도 `{touches}`로 묶지 않고 직렬화한다 — write-set 서로소는 병행의 *필요조건*이지 *충분조건*이
  아니다.

## 책임 분리

| 영역                                                   | relay (도구, 토큰 0)     | 세션 (LLM worker)     | 리뷰어 sub-agent     |
| ---------------------------------------------------- | --------------------- | ------------------- | ---------------- |
| 큐 파싱 / 다음 태스크 선택 · 프롬프트 주입                           | ✅                     | ❌ (큐 안 읽음)          | ❌                |
| 실제 작업 (코드/문서 편집)                                     | ❌                     | ✅                   | ❌                |
| self-check (검증 게이트, 코드 변경 시)                         | ✅ (commit 전 게이트)      | ✅ (작업 중)            | ❌                |
| 코드 리뷰 (코드 변경 시)                                      | worker가 돌렸다고 신뢰       | ✅ 호출 + fixer        | ✅ findings-only  |
| memory lifecycle (`start_task` · `remember` · `finish_task`) | ❌                     | ✅ (아래 MCP 경계 조항)   | ❌                |
| commit · `[x]` 전진 · continue/done · CURRENT_STATE 갱신 | ✅                     | ❌                   | ❌                |
| 결과 선언 (`.relay/last_session`)                        | 읽기                    | ✅ `success`/`error` | ❌                |

## TDD 개발 규칙 (코드 변경 시)

* 구현 전에 이번 태스크의 핵심 동작을 고정하는 **가장 작은 실패 테스트/검증**을 먼저 작성한다.
* 그 테스트가 실제로 실패하는 것을 확인한 뒤, 최소 구현으로 green을 만든다.
* TDD는 exhaustive testing이 아니다. 이번 태스크의 핵심 behavior를 보호하는 최소 검증이면 된다.
* 테스트를 추가할 때는 새 mock, fixture, builder, trait, helper를 만들기 전에 기존 테스트 helper와 기존 seam을 먼저 찾는다.
* test-only abstraction은 production boundary가 이미 존재할 때만 만든다.
* 순수 리팩터링·문서성 주석·테스트 하네스 자체 수리·작은 UI copy/logging/wiring처럼
  "먼저 실패 테스트"가 부자연스럽거나 무의미한 경우에는 그 이유를 작업 결과에 짧게 남기고,
  대신 기존 테스트/새 회귀 테스트/targeted validation 중 가장 작은 검증으로 보호한다.
* 테스트를 생략한 채 코드를 바꾸는 것은 기본적으로 금지한다.

### UI visual verification budget (UI가 있는 프로젝트)

* UI 검증은 변경 크기와 위험도에 비례한다. 모든 UI 변경을 매번 full dogfood/screenshot pass로
  확대하지 않는다.
* 작은 copy, spacing, color, disabled-state, 단일 컴포넌트 wiring 변경은 관련 automated
  test/build와 해당 화면의 짧은 manual smoke면 충분하다.
* layout 구조, first viewport 정보 우선순위, scroll/overflow, responsive collapse, modal/dialog,
  navigation, run/mutation safety state를 바꾸면 affected viewport를 실제로 한 번 열어 확인한다.
* milestone acceptance나 dogfood note가 명시된 태스크만 end-to-end visual verification, screenshot
  저장, 여러 viewport 확인을 요구한다.

## 구현 예산 규칙

이 프로젝트의 구현 예산 규칙이다. 전역 OS 설정에 의존하지 말고, 이 파일과 task-specific
프롬프트를 기준으로 따른다. **핵심은 "가장 작은, 실제로 동작하는 구현"이다.**

### 구현 순서

1. 기존 코드에서 같은 역할을 하는 함수, 타입, helper, 테스트를 먼저 찾는다.
2. 언어 stdlib, 플랫폼 native API, 이미 설치된 dependency로 해결 가능한지 확인한다.
3. 새 dependency, 새 trait, 새 abstraction, 새 global state를 추가하기 전에 필요성을 증명한다.
4. 테스트가 요구하는 동작을 만족하는 가장 작은 production change를 작성한다.
5. green 이후에는 diff를 다시 읽고 제거 가능한 wrapper, duplication, speculative branch, over-generalized type을 줄인다.
6. 단순화가 safety invariant를 약화하면 단순화하지 않는다.
* 핵심 control-plane/데이터 무결성·동시성·외부 경계 코드는 보수적으로 — 기본 `ultra` 단순화 금지.

### 절대 줄이지 말 것

다음은 diff를 줄이기 위해 제거하거나 약화하지 않는다.

* tests or validation
* queue durability
* idempotent task advancement
* crash-safe session state
* stop/cancel semantics
* handoff completeness
* git safety
* provider stdout/stderr capture
* user-visible error reporting
* security boundary
* data-loss prevention
* explicit task requirements

### 의도적 shortcut

* 지금은 단순 구현이 맞지만 나중에 확장 조건이 분명한 경우, 짧은 주석으로 future trigger를 남긴다.
  shortcut 주석은 핑계가 아니라 future trigger다. 현재 요구사항을 깨는 shortcut은 금지한다.

## 코드 검증 (코드를 건드렸을 때 self-check)

레포 루트에서 **이 프로젝트의 검증 게이트**를 실행한다:

```sh
npm run typecheck
npm run verify
```

* 게이트 트리거 파일: `src/**/*.ts`, `scripts/**/*.mjs`, `package.json`, `tsconfig.json`.
* `npm run verify`는 로컬 Ollama가 필요한 integration 게이트다. `verify:offline`이 생기면
  순수 store/config/text 변경은 그것부터 돌리고, `success` 전에는 integration도 돌린다.
* 코드를 안 건드린 Task는 생략한다.
* relay도 commit 직전에 동일 게이트를 다시 돌린다 — 게이트 트리거 파일 변경이 있으면.
* self-check가 실패하면 best judgement로 수정하고 다시 검증한다.
* 검증 실패를 해결할 수 없으면 `success`를 선언하지 말고 `error: <사유>`를 선언한다.

## 코드 변경 시 자가리뷰

트리거는 검증 게이트와 동일하다: 게이트 트리거 파일(`src/**/*.ts`·`scripts/**/*.mjs`·
`package.json`·`tsconfig.json`) 변경.

1. 코드 리뷰 도구가 있으면 1차 리뷰를 **findings-only 모드로** 실행한다(리뷰어가 직접 commit해
   relay-소유-commit과 충돌하지 않도록). 도구가 없으면 worker가 diff를 직접 자가리뷰한다.
2. 리뷰어는 diff에 맞춰 리뷰어 sub-agent를 띄우고 **findings만** 낸다. 코드는 worker가 고친다.
3. findings는 worker가 best judgement로 **반드시** 수정한다. 미루기, 생략, 포기는 없다.
4. 수정 후 worker가 diff를 다시 자가리뷰해서 sanity를 확인한다. 새 문제가 보이면 3으로 돌아간다.
5. 가능하면 findings 해소 후 현재 diff에서 제거 가능한 over-engineering을 한 번 더 점검한다.
   단, correctness/safety 판단은 리뷰·테스트가 우선이다.
6. 결정이 애매하면 결정-기록 컨벤션(`docs/decisions/README.md` · `docs/knowledge/README.md`)에
   따라 `docs/decisions/`(설계 영향) 또는 `docs/knowledge/`(그 외)에 문서화한다.
7. findings 해소, 필요한 단순화, 필요한 문서화, 최종 검증이 끝난 뒤에만 `success`를 선언한다.

문서만 바꾼 Task는 이 리뷰를 생략한다.

## 학습 회수/기록 (코드 변경 시)

자가리뷰의 형제 단계다. 트리거는 검증 게이트·자가리뷰와 동일하다. relay가 세션 시작 시
`docs/knowledge/` frontmatter에서 derive한 **학습 메뉴**(`- <경로> — <summary>`)를 프롬프트에
주입한다.

1. **회수.** 주입된 학습 메뉴를 훑어 이번 태스크와 관련된 항목이 있으면 그 본문(`docs/knowledge/<slug>.md`)을
   **읽고** 시작한다. 메뉴는 색인일 뿐이다 — 관련 교훈을 모른 채 같은 함정을 다시 밟지 않는다.
   메뉴가 비어 있거나 관련 항목이 없으면 회수는 자연히 생략된다.
2. **기록.** 작업 중 발견한 **비자명한 교훈·환경 함정·버그 근본원인**은 미루거나 포기하지 말고
   `docs/knowledge/<slug>.md`에 기록한다. 파일 맨 위에 `summary` frontmatter(한 줄, 필수)를 포함해야
   relay가 다음 세션 메뉴로 derive한다(형식: `docs/knowledge/README.md`).
   미래 태스크가 *따라야 하는 계약*이면 knowledge가 아니라 ADR이다 — README의 경계 표를 따른다.
3. 회수·기록이 끝난 뒤에만 `success`를 선언한다. 기록할 비자명한 교훈이 없었으면 그대로 진행한다
   (없는 교훈을 지어내지 않는다).

문서만 바꾼 Task는 **회수 주입은 그대로 받되**(읽으면 더 나은 판단을 한다) **capture 의무는 면제**한다.

## Self Improvement Memory MCP — 경계 조항

이 프로젝트는 `self-improvement-memory` MCP를 **cross-project 개인 기억층**으로 사용한다.
아키텍처·상태 모델 전체상은 `Overview.md`를 본다.

### 경계 — 어긋나면 이 순서로 이긴다

* **memory는 advisory hint다.** 레포 문서·코드와 충돌하면 **레포가 이긴다** — 최상위 원칙
  "레포지토리가 source of truth"는 MCP memory에도 그대로 적용된다.
* **이 레포의 교훈·결정의 정본은 레포다.** 교훈·환경 함정·버그 근본원인 →
  `docs/knowledge/<slug>.md`, 미래 태스크가 따라야 하는 계약·결정 → `docs/decisions/`(ADR).
  relay 학습 메뉴는 이 채널만 읽는다. MCP memory는 **레포를 넘어 재사용되는 것**(사용자 선호,
  도구 동작, 하네스 함정)에 쓴다. 프로젝트 계약을 MCP에만 저장하지 않는다 — 필요하면 양쪽에
  기록하되 레포가 정본이다.
* **상태 모델:** `remember`/`record_failure`는 `candidate`로 저장되며 **`promoted`가 되기 전에는
  recall되지 않는다.** 승격은 `validate_memory` → `promote_memory` 명시 2단계다. 후보 점검은
  `list_candidates`. "저장했으니 다음에 알아서 뜬다"는 가정은 틀리다.

### lifecycle (에이전트 책임)

MCP 서버는 대화를 자동으로 보지 못한다. hook이 없는 하네스에서는 아래 호출이 에이전트 책임이고,
hook이 있어도 durable 기억의 저장 판단은 항상 에이전트 몫이다.

* **작업 시작:** `start_task`를 호출하고 반환된 memory를 계획·체크리스트에 반영한다. 위험하거나
  반복될 만한 작업 전에는 `recall`/`self_reflect`로 조회한다. (MCP의 TaskSession은 relay의
  worker 세션과 다른 개념이다.)
* **작업 중:** durable한 개인 기억 — 사용자 선호, 도구 동작, 워크플로 규칙, 재발 가능한 디버깅
  통찰 — 이 생기면 `remember`. 실패·잘못된 가정·near miss는 `record_failure` 또는
  `remember(kind: "failure")`. 좋은 memory는 나중에 검색될 구체성으로 쓴다 —
  나쁨: "테스트 조심해라". 좋음: "Windows PowerShell에서 Bash heredoc은 실패한다.
  here-string이나 apply_patch를 쓴다."
* **작업 종료:** `finish_task`에 `outcome`·`learned`·`nextAction`·`status`와, 실제로 도움이 된
  memory id들(`usedMemoryIds`)을 남긴다 — usefulness 신호가 여기서 나온다.
* **hook 계약:** hook이 있는 하네스는 `node dist/hook.js <event> <harness>`를 쓴다.
  예: `UserPromptSubmit codex`, `PostToolUse claude`, `Stop ollama-agent`.

## 안전 (지금부터 고정)

다음은 사람 승인 없이 하지 않는다.

* `git push`
* `force-push`
* 배포
* 파괴적 파일 삭제
* 시크릿 / API 키 취급
* 결제 변경
* 외부로 내보내는 동작

로컬 commit까지는 relay가 자동화할 수 있지만, push 전에는 사람 승인이 필요하다.
원칙: "commit까지 자동, push 전에 승인".

* **데이터 경계:** memory hook은 프롬프트·도구 출력을 로컬 전역 스토어에 저장한다. 마스킹은
  best-effort 방어일 뿐이므로, 시크릿을 프롬프트·터미널 출력에 노출하지 않는 것이 1차 방어다.
  raw 이벤트·memory를 외부로 내보내는 동작은 위의 "외부로 내보내는 동작"에 해당한다.
