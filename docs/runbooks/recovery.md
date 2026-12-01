# Runbook — 개인 데이터 git 노출 복구 (history 대응 · rotation)

> 대상 사건: `data.pre-dogfood-backup-20260702/**`(개인 memory store backup 4개 파일)이
> git에 추적된 채 커밋됨. 설계서 근거: `docs/plans/2026-07-10-001-refactor-repository-improvement-design-plan.md`
> §P1 · §T1 · §11 Q1.
>
> **이 runbook의 모든 history rewrite·원격 조치는 사람 승인 게이트 뒤에 있다.**
> relay/worker 세션은 실행하지 않는다 — "commit까지 자동, push 전에 승인" 원칙(AGENTS.md §안전)과 동일하게,
> 아래 절차는 사람이 직접 수행한다.

## 1. 사건 요약 (완료된 조치)

| 항목 | 값 |
| --- | --- |
| 노출 파일 | `checkpoints.jsonl`, `memories.jsonl`, `sessions.jsonl`, `graphify/self-improvement-graph.json` |
| 도입 커밋 | `359403a` — 로컬 `origin/main`(비공개 GitHub)의 조상 |
| 불완전 조치 | `06fe0dd`(A1-T01) — `.gitignore`에 `data.*/`만 추가, untrack 누락 |
| index 제거 | R18-T01 — `git rm -r --cached data.pre-dogfood-backup-20260702` (2026-07-10) |
| 재발 방지 | `scripts/verify-offline.mjs`의 forbidden-path guard (`git ls-files` 기반, `data*`/`.memory/`/`.relay/`/`.env` 검출) |
| repo 밖 백업 | `~/.self-improvement-memory-mcp/backups\pre-dogfood-backup-20260702\` (checksum 대조 완료, `SHA256SUMS` 동봉) |

백업 checksum (SHA-256):

```
8DC01162BD0E5FCC7B742900FCE7CE19E72031DDA4309ABE7BA4E611ADEE845D  checkpoints.jsonl
52929E387D72AF71BB549E4E0332C4B233B1E95471FF02E352BC8F9DDBB4CD6D  graphify/self-improvement-graph.json
E5E043FD30157493453267BE8BC0135C8920044A0AB4D8D52EDD915373021D16  memories.jsonl
D25AEC514B4E12835CBD629884A0E9E4F3F5E4C8E119BD2EA3BEDD6A82B0235E  sessions.jsonl
```

**index 제거는 history를 지우지 않는다.** `359403a`와 그 이후 커밋에는 파일이 그대로 남아 있고,
`origin/main`을 clone/fetch한 모든 사본에도 남아 있다. 남은 노출을 끝내려면 아래 §3이 필요하다.

## 2. 선행 판단 — Q1: remote가 누구와 공유되었는가

history 대응의 범위는 설계서 §11 Q1의 답이 결정한다. 진행 전에 확인:

1. GitHub repo의 visibility(비공개 여부)와 collaborator 목록.
2. fork/clone 여부(GitHub insights, 알려진 사본).
3. CI/미러링 등 history를 복제하는 자동화 유무.

- **개인 로컬/비공개 remote뿐** → §3(local rewrite + force push)로 충분. rotation(§4)은 저비용이므로 그래도 수행 권장.
- **제3자 clone 존재** → §3 + §4 전부, 그리고 사본 보유자에게 clone 폐기·re-clone 안내.

## 3. History rewrite 절차 (사람 승인 필수)

> 승인 게이트: force-push는 AGENTS.md §안전의 명시적 사람-승인 항목이다.
> rewrite는 기존 clone을 전부 무효화한다 — 진행 중인 worktree/브랜치를 먼저 정리한다.

1. **사전 백업**: `git clone --mirror <repo> <safe-location>`으로 rewrite 전 전체 history를 보존한다.
2. **rewrite 도구**: [`git filter-repo`](https://github.com/newren/git-filter-repo) 권장(BFG도 가능).

   ```sh
   git filter-repo --invert-paths --path data.pre-dogfood-backup-20260702
   ```

3. **검증**: rewrite 후 전 history에서 부재를 확인한다.

   ```sh
   git log --all --oneline -- data.pre-dogfood-backup-20260702   # 출력 0줄이어야 함
   ```

4. **원격 반영** (사람이 직접): 모든 브랜치·태그 force push 후, GitHub 측 잔존 사본
   (cached view·PR·fork)은 GitHub Support의 sensitive-data removal 절차로 제거를 요청한다.
5. **사본 재동기화**: 모든 로컬 clone·relay worktree는 rewrite된 remote에서 fresh clone한다
   (기존 clone에 fetch하면 옛 object가 되살아날 수 있다).

## 4. Secret rotation 절차

backup JSONL에는 prompt·session·task·repository 경로와 잠재적 credential 흔적이 들어갈 수 있다
(§P1). masking은 best-effort이므로 노출을 가정하고 rotate한다.

1. **인벤토리**: repo 밖 백업(§1 위치)에서 노출 파일을 열어 credential-형 문자열
   (API key, token, password, 내부 URL)을 목록화한다. 이 검사도 로컬에서만 수행한다.
2. **rotate**: 발견된 각 credential을 발급처에서 폐기·재발급한다. 발견 여부와 무관하게,
   backup 기간(2026-07-02 이전)에 세션에서 다뤄진 것으로 알려진 키는 rotate한다.
3. **기록**: rotate한 항목·일시를 이 runbook 하단이나 별도 보안 노트에 남긴다(값 자체는 기록 금지).

## 5. Backup rotation·보존 정책

- 정본 보존 위치: `~/.self-improvement-memory-mcp/backups\<name>\` — repo 밖, 로컬 전용.
- 새 backup을 만들 때: 같은 위치에 두고, `SHA256SUMS`를 생성해 원본과 대조한 뒤에만 원본 정리를 진행한다.
- repo 안(`data.*` 포함)에는 backup을 두지 않는다 — `.gitignore`가 아니라 verify-offline의
  forbidden-path guard가 실질 방어선이다(추적된 뒤에는 `.gitignore`가 막지 못한다, `06fe0dd` 교훈).
- 각 checkout의 working tree에 남은 `data.pre-dogfood-backup-20260702/` 사본은 untracked·ignored 상태다.
  §3 rewrite와 백업 무결성 확인이 끝난 뒤에만 삭제한다(파괴적 삭제 = 사람 승인).
