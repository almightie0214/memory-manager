# R22 — tgz 배포 패키징 (registry 비공개)

## Goal

`npm pack` 한 번으로 설치 가능한 tarball이 나오고, 받는 쪽은 `npm i -g <file>.tgz`만으로
MM(server·hook·CLI)을 쓸 수 있게 한다. 공개 registry 발행은 하지 않는다(2026-07-21 결정) —
`private: true`는 publish 가드로 **유지**한다(npm pack/설치는 private와 무관).

## Design decisions

* **배포 채널 = tgz 파일 전달.** publish 없음. 나중에 공개하고 싶으면 같은 tarball을
  `npm publish`하면 되도록, 패키징은 정식 publish 규격으로 만든다.
* **`prepack` = build.** `npm pack`이 알아서 tsc를 돌린다 — package.json 주석의 기존 경고대로
  `prepare`는 쓰지 않는다(설치기 `npm ci --omit=dev`가 devDeps 없이 prepare를 발화시키는 함정).
  기존 `build`(tsc) 스크립트와 pretest/prestart 등 내부 소비자는 불변.
* **`files` 화이트리스트가 유일한 수록 기준** — `dist/**`, `hooks/`, `integrations/`,
  `README.md`, `.env.example`. 개인 데이터·docs/·data*/·.relay/·scripts/ 는 구조적으로 제외
  (블랙리스트가 아니라 화이트리스트라 실수 유입이 불가능).
* **추출 기본 모델 공개화** — env-less fallback `ornith:9b`(개인 커스텀 태그)를 공개 태그
  `qwen3:8b`로 교체한다. 선정 기준: 8-9b급(ornith:9b 동급), 다국어(한국어 추출 창),
  thinking 모델(기존 think:false 경로가 처리). 단일-기본값 불변 유지: fallback을 핀한
  4표면(src/config.ts · reference `.mcp.json` · `.env.example` · installer resolveInstallEnv)과
  verify-offline 단언을 한 세트로 갱신(docs/knowledge/installer-mcp-env-must-match-loadconfig-defaults.md).
  현 사용자 영향 없음: 설치본 `.mcp.json`·persistent env가 이미 ornith:9b를 핀(R19-T05).
* **모델 부재는 기존 안내 경로 재사용** — installer의 presence 경고·404 retryable은 이미 있다.
  tgz 설치(설치기 미경유) 사용자를 위해 status의 추출 모델 표시가 부재를 보이게만 확인한다.

## Requirements

### P1 — pack 규격

* `npm pack`이 유효 tarball을 만든다: `prepack`이 빌드, `files` 화이트리스트 수록,
  `bin` 두 개(server·hook)가 tarball 내 실존 파일을 가리킨다.
* `npm run dist` = pack 별칭(산출 파일명 stdout).
* offline 게이트에 `npm pack --dry-run --json` 기반 단언 추가: dist bin 파일 포함,
  `docs/`·`data*`·`.relay/`·`scripts/` 미포함.

### P2 — 추출 기본값 공개화

* §Design decisions의 4표면+단언 세트 교체(`ornith:9b` → `qwen3:8b`). 그 외 동작 불변.

### P3 — 설치 문서 (docs only)

* README에 tgz 흐름 추가: `npm run dist` → 파일 전달 → `npm i -g <tgz>` → MCP 등록 스니펫
  (+ hook은 opt-in 파워유저 경로 포인터). R21-T04의 standalone 섹션과 중복 없이 연결.

## V (검증)

* P1은 offline 게이트의 dry-run 단언으로 핀. 실 설치 스모크(`npm i -g` 후 server/hook 기동)는
  수동 1회, 결과는 커밋 메시지에.
* P2는 기존 단일-기본값 verify 단언 갱신으로 핀.

## Acceptance

* 깨끗한 체크아웃에서 `npm run dist` 한 번 → 나온 tgz를 다른 경로에 `npm i -g` → MCP 등록
  스니펫만으로 서버가 뜬다(임베딩은 R21 동의 흐름, 추출은 공개 모델 pull 또는 provider 설정).
* tarball 안에 개인 데이터·레포 문서가 없다.

## Scope boundaries

* registry publish, private registry, 버전 릴리스 자동화, codex 설치기 개편은 비목표.
