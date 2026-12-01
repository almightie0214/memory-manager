---
summary: A live-first read that falls back to the archive on a keyed miss must require EVERY enumerable key present in live (not `.some`), and the archive-retention prune cap must exceed the largest single rotation batch (~4× eventLogCap) or it defeats rotation's resolveEvidence guarantee.
tags: [store, drain, rotation, retention, echo-credit]
---
# live-first + bounded-archive: 두 개의 조용한 함정

> 출처: A4-T02 (docs/plans/2026-07-04-audit-milestones.md §A4). 결론: `creditWindowEcho`를
> `readWithArchive`(archive+live 전량) → live-first + keyed-miss fallback으로 바꾸고, archive에
> 크기 보존 창(`pruneArchives`)을 도입할 때 밟기 쉬운 두 함정.

## TL;DR

1. **keyed fallback 게이트는 `.some`이 아니라 "모든 열거 가능한 key가 live에 있는가"여야 한다.**
   `recallPointer`(rung 1)는 `extractPointerNonces`로 **여러 nonce**를 지목할 수 있다. "matching
   injection이 live에 하나라도 있으면 archive 안 읽음"(`.some`)으로 게이트하면, 두 nonce 중 하나만
   rotation으로 archive에 넘어간 경우 live의 나머지 하나를 찾고 fallback을 건너뛰어 **rotated된
   sibling의 크레딧을 조용히 누락**한다(에러·로그 없음). 지목된 nonce **전부**가 live에 resolve될
   때만 archive를 건너뛴다. sessionId(rung 2)는 injection 수를 payload에서 열거할 수 없으므로
   "세션이 live에 전혀 없을 때만 fallback"이 최선(그 세션의 per-turn injection은 신선할 때 이미
   크레딧됨). keyless(rung 3)는 지목 key가 없으니 절대 archive를 안 읽는다(bookkeeping-Stop 홍수의
   per-marker full-parse 제거 목표).

2. **archive 보존 창 cap은 단일 rotation 배치보다 충분히 커야 한다.** `pruneArchives`를 live
   `eventLogCap`과 같은 값으로 걸면, rotation이 방금 cap개를 archive로 옮긴 직후 그걸 도로 잘라
   `resolveEvidence`의 C4 불변("rotation 후에도 evidence가 archive에서 resolve된다")을 깨뜨린다 —
   기존 "drain rotates the oldest events past the cap (C4)" 테스트가 즉시 red. rotation의 최대 단일
   배치는 bounded deferral(live가 4× cap까지 자라야 rotate) 때문에 ~4× cap이므로, 보존 창은 그보다
   넉넉히 위여야 한다. `ARCHIVE_RETENTION_MULTIPLE = 10`(= 10× eventLogCap)으로 잡았다.

## 본문

- **왜 live-first가 안전한가(대부분):** 크레딧 대상 injection 증거는 시간적으로 최근(해당 Stop
  직전 세션)이라 거의 항상 live에 있다. archive fallback은 rotation이 그 증거를 실제로 옮긴
  드문 경우만을 위한 것이다. 함정 1은 그 "드문 경우"가 multi-nonce에서 partial-visibility로
  나타나는 형태다 — age가 아니라 same-Stop 내 부분 가시성이라 "증거는 최근" 논리로 가려지지 않는다.
- **prune이 pending window를 해치지 않는 이유:** `rotatePending`은 pending checkpoint가 있으면
  그 window 하한보다 오래된 이벤트만 archive로 옮기고(그 window의 이벤트는 live 유지), checkpoint
  marker는 pending 중 아예 archive로 안 보낸다(`cpCut=0`). 따라서 prune이 건드리는 archive는
  이미 처리된 오래된 레코드뿐이고, pending window가 필요로 하는 최근 archive 이벤트는 보존 창
  안(최근 10× cap)에 든다. 옛 candidate의 evidence resolvability를 잃는 것은 문서화된 retention
  tradeoff다.
- **관련:** [[readwitharchive-slicing-path-needs-id-dedup]](같은 readWithArchive 소비자 전환의
  자매 함정), [[rotation-must-respect-consumer-offset-not-just-its-own]](추출 경로가 full-archive
  재읽기를 거부한 원칙 — 이 태스크가 echo 경로에 같은 원칙을 적용), [[echo-orphan-sweep-must-be-ttl-gated-not-immediate]].
