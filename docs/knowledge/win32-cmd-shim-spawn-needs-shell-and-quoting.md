---
summary: On win32, spawning an npm-installed CLI (a .cmd shim) from execFile needs shell:true, and with shell:true Node does NOT auto-quote args — quote each arg AND double a trailing backslash run before the closing quote, else a path like "C:\" escapes the quote and reopens the command line to injection.
tags: [windows, child_process, security, shell]
---
# win32 .cmd shim spawn needs shell:true + careful quoting

> 출처: A3-T11 (`docs/plans/2026-07-04-audit-milestones.md` §A3). sync_graphify가 win32에서 npm-installed `graphify`(.cmd shim)를 execFile로 스폰하지 못해 항상 ENOENT/EINVAL로 실패하던 문제.

## TL;DR

On Windows, an npm-installed CLI is a `graphify.cmd` shim; `execFile("graphify", ...)` cannot spawn a `.cmd` without a shell, so it needs `{shell: true}`. But `shell:true` makes Node build the command line by joining args with spaces and does **not** quote them — so you must quote each arg yourself. And a value with a **trailing backslash** (drive roots like `C:\`, any dir path) must have its trailing backslash run **doubled** before the closing quote, or `"C:\"` parses as an escaped quote and lets the rest of the command line be reinterpreted (shell injection via a controlled path).

## 본문

Two coupled facts:

1. **`.cmd`/`.bat` need a shell.** `child_process.execFile`/`spawn` without `shell:true` calls `CreateProcess`, which won't run a `.cmd` batch shim — you get ENOENT/EINVAL. Node's own docs note this; npm CLIs on Windows are batch shims. Gate the shell on `process.platform === "win32"` only (POSIX passes the args array directly, no quoting needed, no shell).

2. **`shell:true` disables arg quoting.** With `shell:true`, `execFile(file, args)` builds `file arg1 arg2 ...` verbatim into `cmd.exe /d /s /c "..."`. Args with spaces/metacharacters must be wrapped in `"..."`. Windows filenames can't contain `"`, so `"${arg}"` is safe *except* for a trailing backslash: `"C:\"` → the `\"` is read as a literal quote, the argument never closes, and the tail of the command line becomes injectable. Fix: `arg.replace(/(\\+)$/, "$1$1")` doubles the trailing backslash run so the closing quote stays literal (`"C:\\"`).

Also useful for honest failure reporting on win32: a missing command through `cmd.exe` exits with **9009** (locale-independent "command not found"), not ENOENT — the English `"is not recognized"` string is locale-dependent, so branch on the exit code too.

확인: `npm run verify`의 "sync_graphify reports distinctly and never blocks the server when CLI is absent" 스텝이 (graphify 부재 상태의) win32 shell 스폰 경로가 구분된 에러 텍스트를 반환하고 이벤트 루프를 막지 않음을 가드한다.
