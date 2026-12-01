---
summary: A fire-and-forget hook that budget-races an async recall (Promise.race vs setTimeout) must call process.exit(0) explicitly — the lost race's in-flight fetch keeps the event loop open otherwise. Write-then-exit(0) does not truncate here because the pointer is written well before exit (awaits + small write), NOT because pipe stdout is synchronous — it is only blocking on POSIX, async on Windows.
tags: [hook, fail-open, node]
---
# Hook budget-race needs an explicit process.exit(0)

> 출처: R4-T03 (설계 `docs/design/R4-memory-pipeline-retrieval.md` §P3). 결론: budget으로 async를
> 버릴 때 자연 종료에 기대지 말고 명시적으로 exit한다.

## TL;DR
`Promise.race([recall, timeout→null])`로 3s budget을 걸면 timeout이 이겨도 진 쪽의 embed
`fetch`가 여전히 event loop를 붙잡는다 → hook 프로세스가 자연 종료로는 안 끝나고 매달린다.
`process.exit(0)`로 강제 종료해야 fail-open(무출력 exit 0)이 실제로 빠르다.

## 본문
- **왜 매달리나:** `Promise.race`는 먼저 끝난 promise로 resolve할 뿐, 진 promise를 취소하지
  않는다. 진 쪽 `store.search`의 `embedText` fetch가 pending이면 그 async가 event loop를
  열어둔다. top-level `await` 뒤 자연 종료를 기대하면 fetch가 끝날 때까지(또는 내부 abort까지)
  프로세스가 산다 — budget이 무의미해진다.
- **고침:** smart 분기 처리 뒤 무조건 `process.exit(0)`. 이러면 timeout 승리 직후 프로세스가
  죽으며 in-flight fetch도 함께 정리된다.
- **stdout truncation이 왜 안 나나 (근거를 pipe-blocking으로 착각 금지):** `process.stdout.write()`가
  **POSIX pipe에서만** blocking(synchronous)이고, **Windows(이 프로젝트 주 플랫폼)에선 async**다 —
  그래서 "pipe write는 blocking이니 write 직후 exit(0)해도 안전"은 Windows에서 틀린 근거다. 실제
  안전성은 (a) pointer write가 `process.exit(0)`보다 **한참 앞**에서 일어나고, 그 사이 smart 분기의
  여러 `await`가 flush에 시간을 주며, (b) pointer 블록이 작다는 데서 온다. 미래 리팩터가 이 근거를
  믿고 write를 exit 직전으로 옮기면 Windows에서 truncation이 날 수 있으니, print와 exit 사이의
  await/write 순서를 근거로 유지한다. (R4-T03에서 20KB 블록 100회 반복, truncation 0회 확인은
  POSIX pipe 관측이다.)
