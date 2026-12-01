---
summary: R15 label export's spine is McpRecall — the ONLY channel carrying per-candidate cosine scores — but the DEPLOYED hook is an installer copy under ~/plugins/self-improvement-memory that predates R11-K3, so live sessions emit MemoryInjection (nonce+ids) with no matching knowledge-recall McpRecall; 628 real serves + 144 echoes bind to nothing and effectiveSample reads 0, a stale-install starvation misreported as "insufficient sample". Rebuilding dist is not enough — the installer must re-copy.
tags: [recall, replay, eval, deploy, hook, label-export]
---

> 출처: 2026-07-07 operator investigation of R15-E3's INSUFFICIENT-SAMPLE round
> (docs/proposals/2026-07-07-usefulness-boost.md). 설계: docs/design/R15-recall-replay-eval.md §E1/§E2.

## 증상

R15-E3 usefulness-boost 라운드가 effectiveSample=0 (both segments)로 "insufficient sample"을 냈다.
겉보기엔 "데이터가 안 쌓였다"지만 실제로는 반대다 — 데이터는 넘치는데 eval 입력에 안 꽂혔다.

## 실물

- `recall-labels.json`(E1 export) = **16 calls, 전부 `served:[]` / `nonce:null` / `echoed:[]`**, 전부
  MM 자기 레포 `start_task`.
- 같은 데이터 디렉터리: **MemoryInjection 628건**(실제 주입 id 보유), **echo 파일 144개**(221줄, kn: hit
  136줄). 회수·echo는 활발히 돌고 있었다.

## 근본원인 (build ≠ deploy)

- E1 export의 spine은 `McpRecall` 이벤트뿐이다(`src/label-export.ts` — `ev.event === "McpRecall"`).
  replay가 필요로 하는 per-candidate cosine 점수는 **오직 `McpRecall.scores`에만** 산다 —
  `MemoryInjection`엔 점수 필드가 없다(id + nonce만).
- hook 서빙 경로가 그 McpRecall(점수 포함)을 찍는 코드는 **R11-K3**(`src/hook.ts`의
  `logRecall({ tool: "knowledge-recall", ... })`, commit f97d141, 2026-07-05 12:11)에서 추가됐고, 레포
  로컬 `dist/`는 07-05 12:12에 그걸 담아 빌드됐다.
- 그러나 **실제 실행되는 훅은 installer가 복사한 `~/plugins/self-improvement-memory/dist/hook.js`**이다
  (`hooks/hooks.json`이 `node "<PLUGIN_DIR>/dist/hook.js"` 실행). 그 설치본은 **2026-07-04 12:09**자로
  R11-K3 이전 — `grep knowledge-recall` = 0.
- 즉 dist는 리빌드됐지만 **installer 재실행이 안 돼** 설치본이 하루 묵은 채였고, 그래서 07-07까지 모든
  세션이 MemoryInjection만 찍고 knowledge-recall McpRecall은 0건이었다. `candidate-errors.jsonl`에
  recallLog 실패도 없음(= silent throw가 아니라 그 코드가 아예 안 돎).

## 왜 조인이 못 붙나 (조인 로직은 정상)

- MemoryInjection은 nonce만 갖고 spine McpRecall에 붙는 역할이다(`src/label-export.ts`의 sameIds+cwd
  binding). spine McpRecall이 16개 빈 것뿐이라 628 주입 + 144 echo가 붙을 데가 없다.
- 조인 키 자체는 멀쩡하다: `returnedMemoryIds`(`src/checkpoints.ts` buildRecallLog)와
  `injectedMemoryIds`(`src/checkpoints.ts` emitRecallInjection)가 둘 다 `[...memories, ...kn:knowledge]`
  같은 순서 → **두 이벤트만 같이 찍히면 sameIds가 붙는다.** 고칠 건 조인이 아니라 서빙 훅이다.

## 고침

- **installer 재실행**해서 fresh `dist/`를 `~/plugins/self-improvement-memory/`로 재복사한다 —
  `npm run build`만으로는 부족하다(설치된 복사본이 실행되지, 레포 dist가 아니다). 이후 세션부터 scored
  McpRecall이 찍혀 effectiveSample이 앞으로 올라간다.
- **과거분은 백필 불가**: 재배포 이전 628 서빙은 cosine이 애초에 로그에 없어 boost replay가 불가능하다.
  hit/miss 라벨은 남지만 점수 없음. **앞으로만 쌓인다** — 세션을 더 돌린다고 과거가 채워지지 않는다.

## 재발 방지 신호

label export가 "MemoryInjection 多 + non-empty McpRecall ≈0"이면 데이터 부족이 아니라
**stale-install**(서빙 훅이 점수 로깅 코드 미보유)이다. E1/E3 리포트가 이 binding coverage(spine
McpRecall n, injection n, bound/unbound)를 표면화하면 진짜 "insufficient sample"과 구별된다 — 이걸
후속 태스크(R15-T04)로 세운다.
