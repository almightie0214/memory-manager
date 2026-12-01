# docs/knowledge/ — know-how · 판단 메모

> 결정-기록의 **두 위치 중 하나**다. 나머지 하나는 [docs/decisions/](../decisions/README.md).
> markdown = source of truth.

## 여기에 쓰는 것

**설계 계약은 아니지만 다음 사람/세션이 알면 시간을 아끼는 것** — 시운전 결과, 환경 함정,
"이 플래그를 떨구지 마라" 류의 국소 판단, 검증 방법, 왜 이렇게 했는지의 배경.

특징: 미래 태스크가 *반드시 따라야 하는 계약*은 아니다(그건 [ADR](../decisions/README.md)).
대신 **읽으면 더 나은 판단을 하게 되는 맥락**이다.

## 파일 이름

```
docs/knowledge/<slug>.md
```

- `<slug>` — kebab-case 주제 요약. 예: `headless-review-smoke`.
- ADR과 달리 `<task_no>` 접두어를 강제하지 않는다(주제로 찾는 문서라서). 출처 태스크는
  본문 첫 줄 `> 출처:`에 적는다.

## Frontmatter 컨벤션 (인덱스 derive용)

학습 문서는 파일 **맨 위**에 YAML frontmatter를 둔다. relay가 세션 시작 시 이 frontmatter만
스캔해 worker 프롬프트에 주입할 **한 줄 메뉴(`- <경로> — <summary>`)를 derive**한다
(committed INDEX 없음, drift-free).

```yaml
---
summary: 인덱스 메뉴에 그대로 들어갈 한 줄. 자기완결적으로 무엇을 알게 되는지. (필수)
tags: [kebab, kebab]   # 선택 — 후순위 필터링용, 지금은 derive가 쓰지 않음
---
```

- **`summary` 필수, 한 줄.** 메뉴에 literal로 박히므로 줄바꿈 없이 자기완결적으로 쓴다.
- **`tags` 선택.** 코퍼스가 커져 필터가 필요해질 때를 위한 자리. 지금 derive는 무시한다.
- **`> 출처:` 머리줄과 공존한다(대체 아님).** frontmatter는 *기계가 읽는 인덱스 메타데이터*,
  `> 출처:`는 *사람이 읽는 본문 첫 줄*(출처 태스크·설계 링크·결론). 둘 다 둔다.
- **frontmatter 없는 파일은 derive가 첫 `# ` 헤딩 텍스트로 fallback**한다(메뉴에서 빠지지 않음).
  단 헤딩은 summary만큼 압축적이지 않으니, 인덱스에 노출할 핵심 문서는 `summary`를 backfill한다.
- **`README.md`(이 파일)는 메뉴에서 제외된다.**

## 권장 형식 (가벼움 유지)

```markdown
---
summary: <한 줄 요약>
tags: [<kebab>]   # 선택
---
# <주제>

> 출처: <task_no> (설계 <링크>). 결론: <한 줄>.

## TL;DR
바쁜 사람이 읽을 한 줄/표.

## 본문
어떻게 검증했나 / 관찰한 사실 / 박아둘 결정.
```

## ADR과의 경계 — 어디에 쓸지

> **best judgement로 결정하되 반드시 둘 중 한 곳에 기록(미루기·포기 없음).**

| 질문 | 그렇다 | 아니다 |
|---|---|---|
| 미래 태스크가 *따라야 하는 계약*인가? | [docs/decisions/](../decisions/README.md) (ADR) | 여기(knowledge) |
| 설계/아키텍처/인터페이스/데이터모델에 영향? | ADR | 여기 |

경계가 애매하면 더 그럴듯한 쪽에 쓰고 넘어간다 — **기록을 건너뛰는 선택지는 없다.** 자세한
분류 규칙은 [docs/decisions/README.md](../decisions/README.md)의 "분류 규칙" 절을 본다(중복을
피해 한 곳에만 둔다).
