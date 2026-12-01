---
summary: git check-ignore exits 1 (no output) for a path that is already TRACKED even when a .gitignore pattern matches it — use --no-index to ask "will this stay out after git rm --cached", or the silent result misreads as "not covered by .gitignore".
tags: [git, environment, gate]
---

# check-ignore는 추적 중인 파일에 침묵한다 — --no-index로 물어라

## 사건 (2026-07-10, R18-T03)

R18-T01 forbidden-path 게이트가 이 worktree HEAD에서 실패했다(`data.pre-dogfood-backup-20260702/*`
4개가 여전히 추적 중 — [[untrack-intent-must-be-verified-in-commit]] 그대로). `git rm -r --cached`
전에 `.gitignore`가 재추가를 막는지 확인하려고 `git check-ignore -v <path>`를 돌렸더니 **출력 없이
exit 1**이 나와 "패턴이 안 잡히나?"로 오판할 뻔했다. `.gitignore`에는 `data.*/`가 멀쩡히 있었다.

## 규칙

* `git check-ignore`는 **이미 index에 있는 경로에는 매치를 보고하지 않는다** (tracked > ignore).
  침묵 = "패턴 없음"이 아니다.
* "untrack하면 ignore가 유지되나?"는 `git check-ignore -v --no-index <path>`로 묻는다 — index를
  무시하고 순수 패턴 평가만 한다.
* untrack 순서: ① `--no-index`로 패턴 커버 확인 → ② `git rm -r --cached <dir>` (작업 트리 보존)
  → ③ `git status`에 D만 뜨고 untracked로 재등장하지 않는지 확인.
