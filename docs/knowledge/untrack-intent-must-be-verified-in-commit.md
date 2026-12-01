---
summary: R18-T01 documented "git rm -r --cached data.pre-dogfood-backup" as done (runbook §1) but commit 13df955 contains no deletions — the untrack never landed, so the forbidden-path guard it added hard-blocked every later code task; R18-T02 had to verify the out-of-repo backup checksums and redo the untrack in its own worktree index.
tags: [git, relay, worktree, forbidden-path-guard, T1]
---

# index-만 바꾸는 조치(git rm --cached)는 커밋 diff로 착지 여부를 검증해야 한다

> 출처: R18-T02. R18-T01이 추가한 forbidden-path guard(`scripts/verify-offline.mjs`)가
> R18-T02 세션에서 red — `git ls-files`에 `data.pre-dogfood-backup-20260702/**` 4개 파일이
> 여전히 tracked였다.

## 사실

- `docs/runbooks/recovery.md` §1은 "index 제거: R18-T01 — `git rm -r --cached ...` (2026-07-10)"
  라고 **완료로 기록**했지만, 커밋 `13df955`(R18-T01)의 stat에는 삭제가 0건이다. worktree HEAD와
  메인 체크아웃 index 양쪽 모두 여전히 tracked였다.
- 결과: guard는 자기 태스크가 남긴 상태에서 이미 red였고, **이후 모든 코드 태스크의 게이트를
  차단**했다 (guard 자체는 올바르다 — 잡으라고 만든 것을 잡았다).

## 교훈

- **`git rm --cached`류(index-만 변경) 조치는 파일 diff에 안 보인다.** worker/relay 커밋 흐름이
  파일 변경만 집계하면 staged deletion이 유실될 수 있다. 이런 조치를 한 태스크는
  `git show --stat`에 **deletion이 실제로 포함됐는지**를 완료 기준으로 삼아야 한다
  ("문서에 완료라고 적음" ≠ 착지).
- 후속 세션에서 이 게이트에 막히면: 파괴적이지 않다 — `git rm -r --cached`는 디스크 파일을
  지우지 않는다. 단, 진행 전에 런북 §1의 **repo 밖 백업 경로와 SHA-256 checksum을 실제 대조**한
  뒤 untrack한다 (R18-T02가 그렇게 재수행했고, 4개 파일 checksum이 런북 기록과 일치했다).
- 주의: 이 deletion 커밋이 메인 체크아웃으로 전파될 때 git이 working tree의 사본도 지울 수 있다.
  정본은 repo 밖 백업(`~/.self-improvement-memory-mcp/backups/...`)이다 — 런북 §5.

## R18-T05 addendum — worker가 stage한 삭제는 relay commit에서 유실된다 (2회 재발)

- R18-T02도 checksum 대조 후 자기 worktree index에서 untrack을 재수행했지만, 커밋
  `1e7b553`(R18-T02)의 stat에도 `data.pre-dogfood-backup-20260702/**` deletion이 0건이다 —
  R18-T05 worktree(HEAD `816a97d`)에서 4개 파일이 **여전히 tracked**였고 guard가 또 red였다.
- 즉 근본원인은 "worker가 안 했음"이 아니라 **relay의 commit 흐름이 worker가 stage해 둔
  index-only deletion을 집계하지 않는다**는 것이다. worker가 할 수 있는 건 stage까지이므로,
  relay 쪽이 staged deletion을 포함해 커밋하도록 고치기 전까지는 **모든 후속 코드 태스크가
  게이트에 막힐 때마다 같은 untrack을 재수행**하게 된다 (checksum 대조 → `git rm -r --cached`).
- durable fix는 relay 소관이다: commit 시 `git add -A`류로 index 전체를 집계하거나, staged
  deletion을 보존하는 커밋 경로를 쓰는 것. 착지 여부는 여전히 `git show --stat`의 deletion
  포함으로 판정한다.
