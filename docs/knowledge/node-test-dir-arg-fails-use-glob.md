---
summary: node --test에 디렉터리 인자(`test/` 또는 `test`)를 주면 이 레포 환경(Node 24, win32)에서 디렉터리를 entry module로 로드하려다 MODULE_NOT_FOUND로 죽는다 — glob 인자(`"test/*.test.mjs"`)를 쓴다. 또 빈 glob은 exit 255지만 일부 파일만 조용히 빠지는 discovery 회귀는 exit 0이므로, 게이트는 TAP `# tests N` 개수 하한을 함께 assert해야 한다.
tags: [node-test, verify, T10, windows, discovery]
---

# node --test는 glob으로 부르고 test 개수 하한을 assert한다

> 출처: R18-T10 — R18 회귀를 `test/**/*.test.mjs`(native node:test)로 분리하면서.

## 사실

- `node --test test/`와 `node --test test` 모두 Node v24.16.0/win32에서
  `Error: Cannot find module '...\test'` (cjs loader가 디렉터리를 entry로 로드 시도)로 exit 1.
  runner가 디렉터리를 스캔하지 않고 매치된 경로를 그대로 테스트 파일로 실행했다.
- `node --test "test/*.test.mjs"`는 정상 동작한다. 셸 없이 spawn하면(execFileSync) node가
  glob을 직접 해석하므로 win32/linux 양쪽에서 같은 의미다. package.json script에서는
  따옴표로 감싸 sh의 조기 확장 여부와 무관하게 동작한다.
- **빈 discovery는 exit 255**(`# tests 0`)라 execFileSync가 throw하지만, 파일 *일부*가
  네이밍 회귀(예: `.test.mjs` 미준수 rename)로 빠지는 경우는 **exit 0으로 조용히 통과**한다.
  그래서 `scripts/verify-offline.mjs`의 node:test lane 스텝은 `--test-reporter=tap` 출력의
  `# tests N`을 파싱해 하한(현재 ≥7)을 assert한다. test 파일을 추가/이동하면 이 하한도 갱신한다.

## 관련

- lane 배치 규칙은 [[verify-scripts-are-hub-write-set]] · [[status-pure-helper-tests-live-in-verify-offline]]:
  mock-http 필요 여부가 verify.mjs(통합)/offline을 가르고, R18+ 신규 회귀는 test/*.test.mjs가 기본이다.
