# CLAUDE.md

이 프로젝트의 세션 계약은 **`AGENTS.md`**다 — 매 세션 가장 먼저 읽는 운영 계약이다. 이 프로젝트는
auto-relay로 구동된다: relay(도구)가 큐·검증·git·핸드오프를 소유하고, relay가 띄우는 headless
세션은 **순수 worker**다 — relay가 큐의 첫 미완료 태스크로부터 구성해 주입한 **task-specific
프롬프트**를 받아 그 작업만 수행하고, 끝나면 `.relay/last_session`에 `success: <msg>` /
`error: <사유>`만 선언한다(큐·`CURRENT_STATE.md`는 읽지도 쓰지도 않는다).

코드 변경이 있으면 worker는 `success` 전에 검증 게이트(test/lint/format)와 자가리뷰를 돌리고,
findings를 fixer로서 best judgement로 해소하며, 애매한 결정은 결정-기록 컨벤션
(`docs/decisions/README.md` · `docs/knowledge/README.md`)에 따라 문서화한다. 같은 트리거에서
worker는 relay가 주입한 학습 메뉴로 관련 학습을 **회수**하고, 비자명한 교훈/버그는 `summary`
frontmatter를 포함해 `docs/knowledge/<slug>.md`에 **기록**한다. 문서만 바꾼 태스크는 이
리뷰·capture를 생략한다(회수 주입은 받는다).

이 파일은 AGENTS.md를 import해서 **대화형** 세션도 같은 계약(과 언어 규칙)을 매번 지시 없이
로드하도록 한다. 지향하는 최종 설계 전체상은 `Overview.md`에 둔다.

@AGENTS.md
