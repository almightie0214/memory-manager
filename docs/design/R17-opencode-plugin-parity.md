# R17 — opencode 플러그인 vendoring + hook parity

이 문서는 opencode 하네스 통합(플러그인)을 **레포로 vendor**하고, 그 플러그인이 띄우는 hook을
codex/claude 훅과 **동일 계약**(env parity, 이벤트 payload 충실도)으로 맞추는 것을 정의한다.
relay가 큐(`docs/handoff/TASKS.md`)에서 §id를 가리키는 태스크 라인을 읽어 worker에 주입한다 —
**§ id는 안정적으로 유지한다**.

## 배경 — 왜 필요한가

opencode 통합은 `~/.config/opencode/plugins/memory-manager.ts` 하나로 산다 —
`session.created`/`chat.message`/`tool.execute.after`/`experimental.session.compacting`/
`session.idle`·`dispose`를 `node dist/hook.js <event> opencode`로 배선하는 얇은 어댑터다.
codex(`hooks/hooks.json`)·claude 훅과 같은 `hook.js`, 같은 이벤트, `harness="opencode"`.

관측된 현재 상태(정상 동작 중, 이벤트 283+ 로깅):

* `UserPromptSubmit`가 `{prompt, session_id}`를 실어 보내 `eventText`·drain 창 앵커가 산다.
* `session_id`가 전 이벤트 snake_case → `extractSessionId`·binding ladder rung 2가 붙는다.

두 개의 실질 결함:

1. **레포에 없다.** 플러그인은 레포 밖 라이브 파일이다. 최상위 원칙 "레포지토리가 source of
   truth"에 어긋나고, relay 모델에서 worker가 편집→verify→relay commit을 할 수 없다
   (`{touches:}`는 repo-상대, verify는 레포 파일만 덮음, out-of-tree 파일은 relay commit에 안 잡힘).
   codex 훅이 `hooks/hooks.json` 템플릿으로, MCP가 `.mcp.json` 템플릿으로 레포에 사는 것과 같은
   패턴으로 opencode 플러그인도 레포 템플릿이어야 한다.

2. **hook env split-brain (잠재).** 플러그인의 `spawn(node, [HOOK, event, HARNESS])`는 **env를
   전혀 넘기지 않는다** — 띄워진 hook은 opencode 프로세스의 ambient env + `loadConfig()` 기본값으로
   config를 푼다. 그런데 opencode의 MCP config(`opencode.jsonc`)는 `MEMORY_MANAGER_DATA_DIR`·
   `OLLAMA_*` 등을 **MCP 서버 프로세스에만** 굽는다 — 플러그인의 spawn은 그걸 못 본다. 지금은 구운
   값이 전부 `loadConfig()` 기본값과 **우연히 일치**해 hook과 서버가 같은 store·같은 모델로 수렴할
   뿐이다. 하나라도 non-default로 바꾸면 A5-T03이 codex에서 고친 것과 **동일 class의 split**이 난다
   (docs/knowledge/installer-mcp-env-must-match-loadconfig-defaults.md).

3. **PostToolUse tool_input 소실.** `tool.execute.after`가 tool_input을
   `{command: args.command ?? args.cmd ?? tool}`로 뭉갠다 — bash가 아닌 툴(edit/read/write/todo…)은
   실제 인자(파일 경로·편집 내용)가 버려지고 `{command: "<툴이름>"}`만 남는다. drain은 tool_response로
   굴러가지만 "무엇을 했는가"의 절반(입력)이 추출 재료에서 빠진다.

## Scope

* **In:** (S1) opencode 플러그인을 레포 템플릿으로 vendor + 수동 설치 경로 문서화. (S2) 띄워진 hook의
  env parity. (S3) PostToolUse tool_input 충실도.
* **Out(별도):** opencode용 자동 설치기. codex 설치기(`install-codex-plugin.mjs`)는 codex 전용으로
  유지한다 — opencode는 이번 마일스톤에서 수동 복사(vendored 템플릿 → `~/.config/opencode/plugins/`)로
  둔다. 자동화는 필요해지면 후속.
* **Non-goal:** recall 주입 동작 자체(현재 opencode·claude 둘 다 off, 의도된 설정). 모델 품질.

## Requirements

### S1 — 플러그인 vendoring (source of truth를 레포로)

* 라이브 플러그인을 레포에 tracked 템플릿으로 옮긴다: `integrations/opencode/plugin.ts`(경로는
  worker 판단, hooks/ 패턴과 정합하게). 라이브 파일과 **동작 동일**(이벤트 배선·harness·payload 형태
  불변) — 이 태스크는 이동+추적이지 동작 변경이 아니다.
* 플러그인은 **레포 tsc로 컴파일하지 않는다** — `@opencode-ai/plugin`(레포 dependency 아님)·opencode
  런타임 타입에 의존한다. tsconfig에서 제외해 `hooks/hooks.json`과 같은 **템플릿 아티팩트**로 취급한다
  (레포 빌드 산출물 아님, opencode 자체 툴체인에서 로드).
* 하드코딩된 절대 경로(`HOOK`, dataDir 등)는 설치 시점에 바뀌는 값이므로 placeholder/문서화한다 —
  `.mcp.json`·`hooks.json`이 절대 경로를 placeholder로 두고 설치기가 굽는 것과 같은 취지.
* README(또는 hooks/README)에 수동 설치 절차를 적는다: 템플릿을 `~/.config/opencode/plugins/`로
  복사, 경로 치환, `~/.config/opencode/opencode.jsonc`의 MCP 블록 참조.

### S2 — 띄워진 hook의 env parity (split-brain 방지)

* 플러그인이 hook을 spawn할 때, 그 hook이 **MCP 서버와 동일한** `dataDir`·`OLLAMA_*` 모델·
  `SELF_IMPROVE_*`를 풀도록 보장한다. 플러그인은 JS이므로 `spawn`의 `env`에 명시 전달할 수 있다 —
  codex 훅(command 폼이라 env를 못 굽음)보다 유리하다.
* 불변: **hook과 MCP 서버가 같은 store에 쓴다.** 지금의 "기본값 우연 일치"를 명시 parity로 대체한다.
  전달 대상은 `loadConfig()`가 읽는 var 집합 전체다(열거 개수가 아니라 실제 소비 목록 기준 —
  knowledge 문서의 completeness hazard 참조).
* 어떤 값도 non-default로 바뀌어도 hook이 따라오게 한다(또는 따라올 수 없는 경우 codex처럼 loud parity
  신호로 대체 — 단 opencode는 spawn env로 실제 전달이 가능하므로 전달이 1차 답).
* **Q4 확정 (R18-T05, 2026-07-10):** 단일 config source는 **persistent ambient env**다. 플러그인은
  spawn `env`에 `process.env` 전체를 명시 전달한다(allowlist 금지 — completeness 함정). opencode MCP
  block에는 env를 두지 않는다(README > opencode Plugin Install에 migration 포함 안내). 검증:
  verify:offline의 template transpile/env-parity/dispose-ID/fail-open fixture.

### S3 — PostToolUse tool_input 충실도

* `tool.execute.after`가 실제 tool 인자를 보존한다 — `{command: <toolName>}` 붕괴를 없앤다.
* tool_response와 **동일하게** sanitize/truncate 상한을 적용한다(다KB tool_input이 raw 이벤트를
  부풀리지 않게). 목적은 drain 추출이 "무엇을 했는가"의 입력 쪽을 보게 하는 것.

## Design decisions

* **레포가 source of truth (vendoring).** 하네스 통합 아티팩트는 codex(`hooks/hooks.json`)·
  MCP(`.mcp.json`)처럼 레포 템플릿으로 산다. relay가 소유하는 편집→verify→commit 사이클은 레포 트리
  안의 파일에만 성립하므로, vendoring은 fix 2·3의 **선행조건**이다(gold-plating 아님).
* **템플릿 아티팩트, 레포 미컴파일.** 플러그인은 opencode 런타임/타입에 묶여 레포 tsc 밖이다.
  `hooks.json`(JSON 템플릿)과 같은 급 — 레포는 이를 추적·배포용으로 보유하되 빌드하지 않는다.
* **수동 설치 유지(자동화 후속).** codex 설치기는 codex 전용. opencode는 손으로 놓였고, 이번엔 문서화된
  수동 복사로 둔다. 통합이 여럿으로 늘면 그때 공용 설치기를 판단한다.
* **env parity = A5-T03과 동일 class.** split-brain의 근본은 "구운 env가 서버엔 닿고 hook엔 안 닿음".
  codex는 command 폼이라 persistent user env + parity 경고가 durable 답이었다. opencode 플러그인은 JS라
  spawn env로 **실제 전달**할 수 있으니 그게 우선. loadConfig 소비 var **전부** 전달(부분 전달은 완결성
  함정).
* **경계 재확인.** 플러그인은 얇은 어댑터로 유지한다 — 이벤트 배선·payload 형태만 담고 세션/메모리
  판단은 하지 않는다(hook.js가 소유). recall on/off는 `memory-manager.json` 설정 채널로 남긴다.

## V — 검증

* **외부 런타임 어댑터 — 먼저-실패-테스트 예외.** vendored 플러그인은 레포 tsc/verify 밖의 얇은 wiring
  어댑터라 유닛 "먼저 실패 테스트"가 부자연스럽다(AGENTS.md TDD 예외 조항). 대신 **manual opencode
  smoke**로 보호한다: opencode 세션을 한 번 돌려 raw 이벤트 로그에서 확인 —
  (a) `harness="opencode"`, (b) UserPromptSubmit에 `prompt` 텍스트, (c) 전 이벤트 snake_case
  `session_id`, (d) PostToolUse `tool_input`이 실제 인자 보존(붕괴 없음), (e) hook이 쓴 dataDir ==
  MCP 서버 dataDir(같은 store).
* **offline(선택).** S2 parity 로직을 순수 resolver로 뽑는 경우에 한해, "server-env와 hook-env가 같은
  `loadConfig().dataDir`·모델로 수렴"을 verify:offline에서 단언할 수 있다(installer의
  `resolveInstallEnv` parity 테스트와 동형). 순수 seam이 없으면 manual smoke로 충분.

## Acceptance

* opencode 플러그인이 레포 tracked 템플릿으로 존재하고, 라이브 파일과 동작 동일. 수동 설치 절차 문서화.
* 플러그인이 띄운 hook과 MCP 서버가 **같은 store·같은 모델**로 수렴 — 우연 일치가 아니라 명시 parity.
* PostToolUse가 실제 tool_input 인자를 (상한 걸린 채) 보존한다.
* 플러그인은 얇은 어댑터로 유지(세션/메모리 판단 없음), recall on/off 채널 불변.
