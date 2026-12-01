---
summary: Pure helpers living in src/hook.ts cannot be unit-tested — importing dist/hook.js runs its top-level `await readStdin()` (blocks) and `process.exit(0)`. Move the helper to a side-effect-free module (checkpoints.ts) and import it there so verify:offline can call it.
tags: [hook, testing, module-boundary, node]
---
# Hook-entry pure helpers must be extracted to be testable

> 출처: R5-T04 (리뷰 `docs/reviews/2026-07-02-r3-r4-implementation-review.md` §F4). 결론: side-effect
> 있는 엔트리 파일의 순수 함수는 별도 모듈로 옮겨야 회귀 테스트가 가능하다.

`src/hook.ts` is an executable entry: its module top level does `await readStdin()` and ends with
`process.exit(0)`. So `import(".../dist/hook.js")` in a test **hangs on stdin then kills the test
process** — you cannot import a helper out of it.

When a fix needs a runnable check on such a helper (here `eventText`, the recall-query builder),
extract the pure function to a side-effect-free module and have the entry import it. `checkpoints.ts`
already owned the sibling `userAuthoredText`/`fieldText`, so `eventText` moved there; `verify-offline.mjs`
imports it from `dist/checkpoints.js` and asserts directly. The entry file keeps only its IO/exit shell.

Corollary: the subprocess-based tests that *do* exercise the hook (spawn `dist/hook.js` with argv +
stdin) can only assert externally-visible effects (files written, stdout, exit code) — they can't
reach an internal query string. Anything you need to assert on directly belongs in a pure module.
