---
summary: embeddingVersion(model#shape) 범프는 기존 promoted 행을 recall 랭킹에서 조용히 제외한다 — promote_memory/transitionMemory는 재임베드하지 않으므로, memorySearchText shape 범프나 embed 모델 교체 후에는 promoted 행을 재임베드해야 승격이 실제 서빙으로 이어진다(재임베드 레시피 포함).
---

# promoted 행은 embedding-version 범프 후 recall에서 조용히 탈락한다

## 증상

- `memory_stats`의 `embeddingMismatch > 0`, recall/`start_task`가 "No relevant memories found"를
  반환하는데 promoted 행은 분명 존재한다.
- `recall` 출력 말미에 "(N promoted memories excluded from ranking: embedding-model mismatch)"
  주석이 붙는다(`src/index.ts` mismatchNote).

## 근본 원인

- 검색 랭킹은 `memory.embeddingVersion === embeddingVersionFor(config.embedModel)`인 행만 후보로
  삼는다(`src/store.ts` — A4-T08: model#shape 동일성 필터).
- `promote_memory`(→`transitionMemory`)는 state/updatedAt/evidence만 바꾸고 **재임베드하지 않는다.**
  A4-T08 당시 "legacy 행 재임베드는 non-goal"로 결정(`src/store.ts:31` 주석) — 낡은-shape 벡터가
  코사인을 왜곡하느니 랭킹에서 빼는 게 맞다는 취지지만, 그 결과 **범프 이전에 만들어진 행은 승격해도
  서빙되지 않는다.**
- 실사례(2026-07-16): 7/7 A4-T08의 `#text-v2` 범프 이후 당시 promoted 2건(usefulness 54 포함)이
  전부 랭킹 제외 → 9일간 recall 풀이 실질 0건. 일괄 승격 리뷰(24건 promote) 후에도 7/7 이전 생성
  4건이 mismatch로 남아 재임베드가 필요했다.

## 조치 (재임베드 레시피)

임베드는 락 밖에서, 쓰기는 store 자체 관용구(`withLock` → `list` → 수정 → `writeMemories`)로.
TS private은 런타임에 bracket 접근 가능. promoted 사이드카는 쓰기 후 자동 갱신 + mtime 스테일
검증 폴백이 있어 별도 처리 불요.

```js
import { pathToFileURL } from "node:url";
const dist = (f) => import(pathToFileURL(`./dist/${f}`).href);
const { loadConfig } = await dist("config.js");
const { MemoryStore, embeddingVersionFor } = await dist("store.js");
const { memorySearchText } = await dist("text.js");
const { embedText } = await dist("ollama.js");

const config = loadConfig();
const store = new MemoryStore(config);
const version = embeddingVersionFor(config.embedModel);
const mismatched = (await store.list()).filter(
  (m) => m.state === "promoted" && m.embeddingVersion !== version
);
const updates = new Map();
for (const m of mismatched) {
  updates.set(m.id, await embedText(config.ollamaHost, config.embedModel, memorySearchText(m)));
}
await store["withLock"](async () => {
  const memories = await store.list();
  for (const mem of memories) {
    const embedding = updates.get(mem.id);
    if (!embedding || mem.state !== "promoted") continue;
    Object.assign(mem, {
      embedding,
      embeddingModel: config.embedModel,
      embeddingVersion: version,
      embeddingDim: embedding.length,
      updatedAt: new Date().toISOString()
    });
  }
  await store["writeMemories"](memories);
});
```

## 재발 트리거

- `EMBED_TEXT_SHAPE`(`src/store.ts`) 또는 `memorySearchText`(`src/text.ts`) 레이아웃을 바꾸는 모든
  태스크, 그리고 `SELF_IMPROVE_EMBED_MODEL` 교체. 그 태스크의 마무리에 promoted 재임베드를 포함하거나,
  최소한 `memory_stats.embeddingMismatch === 0`을 확인하라. 승격 리뷰를 돌린 직후에도 같은 확인을 하라.
