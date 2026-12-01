---
summary: readWithArchive concatenates archive+live with NO dedup, so any consumer that slices/feeds the raw list (not an id-keyed Map lookup) must dedup by id — the crash window between rotation's archive-append and live-shrink leaves the same records in both files.
tags: [store, rotation, drain]
---
# readWithArchive의 raw-slicing 소비자는 id dedup이 필요하다

> 출처: A3-T05 (docs/plans/2026-07-04-audit-milestones.md §A3). 결론: live-only `readJsonLines`를 `readWithArchive`로 바꾸는 경로는 crash-window 중복 때문에 id dedup을 함께 넣어야 한다.

## TL;DR
`readWithArchive(live, archive, ...)`는 `[...archived, ...live]`를 그냥 이어붙인다(dedup 없음). rotatePending의 crash-order는 archive-append(1) → persist offsets(2) → shrink live(3)라, 2와 3 사이에서 죽으면 rotate된 레코드가 **archive와 live에 동시에** 남는다. `resolveEvidence`/`creditWindowEcho`는 id-keyed `Map`으로 조회해서 중복이 무해하지만, **raw 리스트를 filter/slice해서 소비하는 경로**(예: `extractFromCheckpoint`가 시간창을 만들고 `.slice(-50)`)는 중복 이벤트가 -50 창 슬롯을 두 번 먹고 LLM에 두 번 들어간다.

## 본문
- A3-T05에서 `extractFromCheckpoint`의 이벤트 읽기를 live-only에서 `readWithArchive`로 바꿔야 했다(bounded rotation이 pending 창을 도려내지 못하게 하려고). 그 순간 위 중복이 이 경로에 **새로** 도달 가능해졌다 — live-only일 땐 겹칠 소스가 없어 불가능했던 버그다.
- 해결: 읽은 뒤 `Set<string>`로 id dedup. 단 `id`가 string이 아닌 legacy 이벤트는 각기 distinct이므로 절대 합치지 않는다(`resolveEvidence`의 Map은 `undefined` 키로 전부 뭉개지만 그건 조회 전용이라 무해 — slicing 경로에선 안 됨).
- 교훈: `readJsonLines(live)` → `readWithArchive(live, archive)`로 바꾸는 미래 diff는 그 소비자가 (a) id로 조회만 하는지, (b) raw 리스트를 순회/slice하는지 먼저 본다. (b)면 dedup을 같이 넣는다.
- 관련: [[drain-offset-retryable-vs-poison]](rotation이 pending을 남기는 조건), [[drain-credit-side-effects-inherit-crash-window]](같은 crash-window 계열의 accepted ceiling).
