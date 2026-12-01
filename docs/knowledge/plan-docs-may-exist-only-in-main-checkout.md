---
summary: 태스크가 가리키는 docs/plans/ 설계서가 relay worktree에는 없을 수 있다 — uncommitted로 메인 체크아웃(<repo>)에만 존재하는 경우가 있으므로, worktree에서 파일이 안 보이면 git 이력을 뒤지기 전에 메인 체크아웃 경로를 먼저 확인한다.
tags: [relay, worktree, plans, environment]
---

# 설계서가 worktree에 없으면 메인 체크아웃을 먼저 본다

## 사건 (2026-07-10, R18-T01)

태스크 포인터가 `docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md`를
가리켰지만, relay worktree(`.relay/worktrees/R18-T01`)에는 파일이 없었고
`git log --all`에도 이력이 없었다. 파일은 **메인 체크아웃에 uncommitted 상태로만** 존재했다.

## 규칙

* relay는 메인 체크아웃의 큐/설계서에서 프롬프트를 구성하지만, worktree는 커밋된 HEAD만 반영한다.
  seed 직후의 설계서·큐 문서는 아직 커밋 전일 수 있다.
* worktree에서 포인터 파일이 안 보이면: ① `<repo>/docs/...` 경로를 직접 확인
  (읽기 전용) → ② 그래도 없으면 `error:` 선언. git 이력 부재만으로 "설계서 없음"이라고 판단하지 않는다.
* 메인 체크아웃 파일은 **읽기만** 한다 — worktree 밖 쓰기는 relay 소유권 침범이다.
