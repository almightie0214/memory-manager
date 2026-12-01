---
summary: A corrupt-pipeline-state reset must re-extract (gate-absorbed) but SKIP the non-idempotent credit/correction side effects via a reset flag — a marker-age gate (skip markers older than newest lastUsedAt) cannot do this because markSuccessfulUse stamps lastUsedAt=now, which would also skip every normal-flow marker.
tags: [memory-pipeline, drain, crash-safety, idempotency]
---
# Drain-reset side-effect bounding: gate on a reset flag, not on marker age

> 출처: A2-T06 (설계 `docs/plans/2026-07-04-audit-milestones.md` §A2). 결론: `readPipelineState`가
> corrupt(파싱 실패)로 offset을 0으로 리셋하면 extraction은 재실행해도 gate가 흡수하지만
> credit/correction 같은 **non-idempotent side effect는 재적용하면 안 된다**. 이를 bound하는 올바른
> 축은 `reset` 플래그이지 marker 나이가 아니다. 형제: [[drain-credit-side-effects-inherit-crash-window]].

## TL;DR

- **설계서의 "예: 최신 memory lastUsedAt보다 오래된 marker의 credit skip"은 그대로 쓰면 회귀다.**
  `markSuccessfulUse`가 `lastUsedAt = now`(drain 실시각)로 stamp하기 때문에, 한 번이라도 credit이
  나면 이후 모든 marker(그 `receivedAt`은 항상 과거)가 "최신 lastUsedAt보다 오래됨"으로 판정돼
  **정상 흐름의 credit까지 전부 skip**된다. 같은 drain 안 coalesced run의 두 번째 hook_stop부터도
  깨진다. lastUsedAt은 marker-receivedAt 스케일이 아니라 wall-clock now 스케일이라 비교 자체가 무의미.
- **올바른 축:** corrupt를 감지해 `reset: true`를 올리고, reset일 때만 `creditWindowEcho`(usefulness
  카운터)와 `scanCorrection`(정정 재주석)을 skip한다. reset이 아니면 코드 경로가 **완전히 동일**해
  정상 흐름을 건드리지 않는다.
- **extraction은 skip하지 않는다.** 재추출은 conflict/validation gate가 흡수(dedup)하고, offset을
  못 밀면 corrupt 직전 미처리 candidate가 유실되므로, candidate 보존을 위해 재추출은 돌린다.
- **correction phase는 budget과 무관하게 offset을 밀어야 완전하다.** reset skip을 budget-gated
  loop(`remaining > 0`) 안에 두면, phase (a) 추출이 budget을 소진했을 때 `evOffset`이 0에 멈추고
  다음 (non-reset) drain이 이미 스캔한 correction을 전부 재적용한다 — reset 플래그가 막으려던 바로
  그 재적용. correction은 LLM 비용이 없으니 reset 시 `evOffset = events.length`로 한 번에 민다.

## 본문

- 감지 경계: **corrupt(parse 실패)만** reset으로 친다. **lost(파일 자체 소실)는 첫 실행과 구분
  불가**라 여기서 bound할 수 없다 — `pipeline-state.json`에 fsync가 걸려 있어 lost는 드물다는 데
  기댄다. 파일 없음을 reset으로 처리하면 정상 첫 credit이 죽으므로 하면 안 된다.
- 수용 ceiling: corrupt 시점에 **아직 처리 안 된** marker는 일회성 credit/correction을 잃는다.
  corruption은 torn-write/power-loss급 rare event이고 usefulness는 advisory 카운터라 허용
  범위(형제 문서의 판정과 동일). extraction 유실은 없다(재추출하므로).
- checkpoint phase (a)의 잔여 불완전성: reset drain이 budget을 소진해 일부 checkpoint만 넘기면,
  다음 non-reset drain이 남은(이미 처리됐을 수 있는) checkpoint에 credit을 재적용할 수 있다. 하지만
  checkpoint는 재추출(LLM)이 본질적으로 필요해 correction처럼 공짜로 skip-advance할 수 없고, 이는
  pre-A2-T06 baseline보다 나쁘지 않다(baseline은 reset 시 *항상* 재적용). 완전 crash-safe가
  필요하면 per-marker credited-ledger가 업그레이드 경로다.
- 함께 온 drain 견고화 2건(같은 태스크): (1) drain 시작 시 두 offset을 `min(offset, length)`로
  clamp — raced rotation이 과대 offset을 persist하면 clamp가 그 자리에서 교정·재persist하므로 이후
  marker가 조용히 skip되지 않는다. (2) drain lock은 marker 사이마다 meta.json `createdAt`을
  refresh(mutable identity box, ownership-checked)해 age가 *마지막 진전 이후*를 재게 한다 —
  stale-budget 계산이 세지 않는 per-candidate embed/remember 시간에도 살아있는 holder가 안 뺏긴다.
  release는 box.identity를 호출 시점에 읽어 refresh된 stamp와 비교한다.
