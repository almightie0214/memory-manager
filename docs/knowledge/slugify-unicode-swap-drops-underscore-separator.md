---
summary: Swapping slugify's ASCII `[^\w\s-]` strip for a Unicode `[^\p{L}\p{N}\s-]` one silently deletes `_` (which `\w` kept), gluing underscore-separated words — keep `_` in the allowed class so the later `[-\s_]+`→`-` collapse still turns it into a separator.
tags: [text, slugify, unicode, regex]
---
# slugify's \w→\p{L} swap drops the underscore separator unless you re-add it

> 출처: A4-T09 (`docs/plans/2026-07-04-audit-milestones.md` §A4). 결론: 한글 보존을 위해 slugify의
> strip regex를 `[^\w\s-]` → `[^\p{L}\p{N}\s-]/u`로 바꾸면 `_`가 조용히 사라진다.

## TL;DR

`slugify`는 두 단계로 동작한다: (1) 허용 문자 밖을 strip, (2) `[-\s_]+`를 하이픈 하나로 collapse.
ASCII `\w`에는 `_`가 **포함**돼 있어 1단계가 `_`를 보존하고 2단계가 `foo_bar` → `foo-bar`로 접었다.
Unicode 클래스 `\p{L}\p{N}`에는 `_`가 **없어서** 1단계가 `_`를 지워버리고, 2단계는 이미 사라진
`_`를 못 보므로 `foo_bar` → `foobar`로 단어가 붙는다. 회귀다.

## 본문

- 고정: 허용 클래스에 `_`를 명시적으로 넣는다 — `[^\p{L}\p{N}\s_-]/gu`. 그러면 1단계가 `_`를
  통과시키고 2단계 collapse가 여전히 separator로 처리한다. 동작이 이전과 동일해진다.
- 일반화: `\w`를 유니코드 letter class로 대체할 때 `\w`가 은근히 커버하던 `_`(그리고 ASCII 숫자)를
  잊기 쉽다. `\w === [A-Za-z0-9_]`다. letter/number만 옮기면 `_`가 누락된다.
- `NFKD` → `NFKC`도 함께 바꿨다: `NFKD`는 완성형 한글을 conjoining jamo로 **분해**해 slug가 시각적으로
  깨진 3-codepoint 문자열이 된다. `NFKC`는 합성형을 유지하면서 compatibility 매핑(전각→반각 등)만 적용한다.
- 회귀 가드: `scripts/verify.mjs`의 "mirror sweep ... (A4-T09)" 스텝이 `slugify("foo_bar_baz") ===
  "foo-bar-baz"`와 한글 보존을 함께 단언한다.
