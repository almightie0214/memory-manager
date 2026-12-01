# AR review knowledge는 bounded path marker로 전달한다

> 출처: MM-AR recall relevance Phase 2. 상태: accepted.

## Context

MM의 `Memory context:` pointer는 pull-based worker context를 가리키지만, AR review workflow는
그 파일을 역참조하지 않는다. 따라서 context 파일에 repo knowledge가 있어도 Igor review
packet에는 전달되지 않았다.

AR가 소비하는 stdout 신호와 MM의 served count, context, manifest, evidence가 서로 다른 목록을
나타내면 전달률과 usefulness 관측도 실제 Igor context를 과대계상한다.

## Decision

MM은 기존 pointer와 `mm-knowledge-served:` 다음에 아래 additive marker를 출력한다.

```text
mm-knowledge-paths: kn:docs/knowledge/<slug>.md, ...
```

- marker는 ranking 결과의 순서를 보존하며 최대 5개다.
- 하나의 bounded `servedKnowledge` 목록이 path marker, served count, context의
  `## Repo Knowledge`, recalled-id manifest, `MemoryInjection.injectedMemoryIds` 전부의 정본이다.
- knowledge가 0이면 두 marker를 모두 생략한다.
- context write가 실패하면 기존 fail-open 순서대로 pointer, marker, evidence를 출력하지 않는다.
- path token은 `docs/knowledge/README.md`의 kebab-case `<slug>.md` 파일명 계약을 따른다.
  이 파일명 계약을 넓히려면 MM encoding과 AR decoding을 함께 바꾸는 별도 cross-repo 결정이
  필요하다.

## Consequences

AR는 context 파일을 직접 읽지 않고도 Igor에게 MM-ranked repo path를 전달할 수 있다. MM의
전달·사용 evidence는 Igor가 실제 받은 bounded set과 일치한다. 향후 marker 문법이나 cap 변경은
MM 단독 내부 변경이 아니라 AR consumer와 함께 검증해야 한다.
