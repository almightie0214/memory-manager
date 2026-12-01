---
summary: An fs-mirroring cache's scan must evict entries only when the source is provably gone (readdir ENOENT ⇒ empty scan ⇒ full eviction) and stay fail-open on every other fs error — a blanket catch{return} silently serves deleted files forever, a blanket catch{evict} nukes the cache on transient errors.
tags: [knowledge-index, cache-invalidation, fail-open, fs]
---
# FS-backed cache eviction: distinguish ENOENT from transient errors

> 출처: R11-T02 리뷰 finding. `indexRepoKnowledge`의 `readdir(docsDir)` catch가 무조건 early
> return이라, `docs/knowledge/` **디렉터리 전체**를 지우면 banked doc이 영영 축출되지 않고
> serving이 삭제된 파일 포인터를 계속 내보냈다(파일 단위 삭제는 스캔 diff로 처리되는데
> 디렉터리 삭제만 구멍).

## TL;DR
소스 fs 상태를 미러링하는 캐시(여기선 knowledge index)의 스캔 실패 처리는 두 갈래가 모두 필요하다:

- `ENOENT` (소스가 **확실히** 사라짐) ⇒ 빈 스캔으로 진행해 기존 축출 경로가 전부 걷어내게 한다.
- 그 외 오류(권한, 일시적 I/O) ⇒ fail-open으로 **아무것도 지우지 않고** 종료 — 일시 오류로
  캐시(그리고 그 위의 useCount/missCount 같은 재생성 불가 카운터)를 날리면 안 된다.

`catch { return }` 하나로 퉁치면 전자가 깨지고(영구 stale 서빙), `catch { evict }` 하나로 퉁치면
후자가 깨진다(transient 오류에 캐시 전멸). 오류 코드로 갈라야 한다:

```ts
try { names = await readdir(dir); }
catch (error) {
  if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return; // fail-open
  names = []; // dir truly gone → deletion path evicts everything
}
```

파일 단위 삭제 테스트만 있으면 이 구멍은 안 보인다 — **컨테이너(디렉터리) 자체 삭제** 케이스를
별도 회귀로 둔다.
