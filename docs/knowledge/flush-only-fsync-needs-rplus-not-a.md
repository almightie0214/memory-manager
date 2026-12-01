---
summary: A flush-only fsync helper (sync an existing file without appending) must open with "r+", not "r" or "a" — "r" fails on Windows (FlushFileBuffers needs write access) and "a" silently CREATES a missing file; and because fsync is per-file (not per-handle), one checkpoint-boundary fsync retroactively makes all earlier buffered plain appends to that file power-loss durable.
tags: [store, durability, fsync, windows, crash-safety]
---

# flush-only fsync는 "r+"로 연다 — "r"도 "a"도 함정이다

> 출처: R18-T07 (checkpoint-boundary durability, docs/decisions/R18-T07-ADR-raw-evidence-durability.md).

## 함정

기존 파일을 **append 없이 fsync만** 하려는 helper(`syncFileIfExists`)에서 open flag 선택이 둘 다
조용히 틀린다:

- `open(path, "r")` — POSIX에선 되지만 **Windows에서 실패**한다. `handle.sync()`가 내려가는
  `FlushFileBuffers`는 write access를 요구한다.
- `open(path, "a")` — 파일이 없으면 **빈 파일을 생성**해 버린다. "없으면 no-op"이어야 할 flush가
  eventless 경로에서 빈 `hook-events.jsonl`을 만들며, `existsSync` 기반 테스트/로직을 오염시킨다.

정답: `open(path, "r+")` — 쓰기 접근을 얻되 생성하지 않는다. ENOENT만 no-op으로 삼키고 그 외
오류는 던진다(조용히 삼키면 durability 계약이 소리 없이 약화된다).

## 함께 알아둘 것

- **fsync는 per-file이지 per-handle이 아니다.** 새 handle을 열어 sync해도 그 파일에 앞서
  buffered된 다른 handle의 plain `appendFile` 데이터까지 전부 flush된다. 그래서 checkpoint
  boundary에서 event 파일을 1회 fsync하면 그 window의 plain append 전체가 power-loss durable해진다
  — per-event fsync 없이 같은 보장을 얻는 근거.
- 측정치(Windows 11 NVMe): plain append 2건 p50 0.8ms → fsync append 2건 p50 8.1ms/p95 11ms.
  boundary당 ~10ms는 hook 예산 3000ms 대비 무시 가능, per-event로는 기각 유지.
