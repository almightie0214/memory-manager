---
summary: New worker-facing text in the shared R7 context file (buildRecallInjection) breaks the "byte-identical to pre-R11" acceptance unless gated on the feature actually being present — thread a presence flag, don't add the line unconditionally.
tags: [context-file, byte-identity, r11-knowledge]
---
# Context-file additions must be gated on feature presence to keep byte-identity

> 출처: R11-T03 (설계 docs/design/R11-repo-knowledge-recall.md §K3). 결론: `buildRecallInjection`이 만드는 컨텍스트 파일에 새 지시문을 **무조건** 붙이면 R11-T02의 "코퍼스 없는 레포는 pre-R11과 byte-identical" 수용 기준을 깬다 — 기능이 실제로 활성인지 나타내는 플래그로 gate하라.

## TL;DR

`## Usage Echo`에 `kn:` miss-channel 초대 문구를 추가할 때, 그 줄을 항상 넣으면
`buildRecallInjection(memories, meta, [])`의 출력이 pre-R11과 달라진다. verify-offline의
"empty knowledge is byte-identical" 테스트가 `!contextFile.includes("kn:")`로 이를 지키고
있어서 무조건 추가는 즉시 red다. **해법: `knowledgeCorpusAvailable` 플래그(기본 false)를
`serveRecall` → hook → `emitRecallInjection` → `buildRecallInjection`로 실어**, 워밍된 코퍼스가
있을 때(또는 이번 콜에 knowledge hit이 있을 때)만 그 줄을 낸다. 기본 false라서 코퍼스 없는
레포·플래그 미전달 호출자·기존 테스트는 전부 그대로 byte-identical.

## 본문

- **왜 miss 초대는 hit이 0이어도 떠야 하나:** miss 채널의 존재 이유가 survivorship bias
  제거다 — 랭킹이 0건 서빙해도 worker는 relay의 full M9 메뉴에서 doc을 참고한다. 그 세션이
  가장 중요한 miss 신호인데, "hit이 있을 때만" 초대하면 정확히 그 경우를 놓친다. 그래서 gate는
  "hit이 있나"가 아니라 **"코퍼스가 워밍됐나(`docs.length > 0`)"**여야 한다.
- **왜 union 트리거 밖에선 못 뜨나:** miss 초대는 컨텍스트 파일에 실려 나가고, 컨텍스트 파일은
  (memory ∪ knowledge) 히트가 하나라도 있어야 쓰인다. memory·knowledge 둘 다 0이면 주입 자체가
  없으니(에코 nonce도 없음) miss를 담을 채널이 원천적으로 없다 — 이는 T02 union 트리거의 내재적
  한계이지 버그가 아니다.
- **일반화:** 여러 트리거에서 공유되는 산출물(여기선 R7 컨텍스트 파일)에 특정 기능용 텍스트를
  넣을 땐, 그 기능이 이 레포/이 콜에 실제로 적용되는지를 나타내는 신호로 조건화하라. "항상
  붙여도 harmless(drain에서 fail-open 무시)"는 맞지만, byte-identity 수용 기준을 약화시키는 건
  별개 문제다.
