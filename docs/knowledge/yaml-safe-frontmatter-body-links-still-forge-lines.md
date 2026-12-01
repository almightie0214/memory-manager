---
summary: Quoting mirror-note frontmatter scalars (yamlScalar) is not enough — the markdown BODY interpolates the same caller fields raw into `[[project]]` link lines and headings, so a newline in project/harness still forges a line like "state: forged" in the note; body link targets/headings must be one-lined (compactLine), and forgery guards must scan the whole note, not just the frontmatter block.
tags: [mirror, yaml, injection, integrations, P10]
---
# frontmatter만 YAML-safe로 만들면 본문 링크가 여전히 라인을 위조한다

> 출처: R18-T09 (§P10). `project: "p\nstate: forged"`로 쓴 회귀 테스트가 frontmatter 수정
> 후에도 red — 위조 라인은 frontmatter가 아니라 **본문 Connections의 `[[${memory.project}]]`**
> 에서 나왔다.

## 사실

- `src/integrations.ts`의 derived note는 같은 caller-controlled 필드(project/harness/tags/related,
  title)를 두 곳에 쓴다: frontmatter scalar **그리고** 본문(`# ${title}` 헤딩, `## Links`/
  `## Connections`의 `[[...]]` 링크). frontmatter를 `yamlScalar`로 quoting해도 본문 raw
  interpolation의 newline이 "state: forged" 같은 라인을 만들어낸다.
- frontmatter 파서는 `---` 블록만 읽으므로 구조 변조는 아니지만, `state:`류 라인을 grep하는
  소비자·가드는 속는다. 링크 target의 newline은 어차피 깨진 markdown이다.

## 규칙

- caller 필드를 note에 넣는 **모든 자리**를 처리한다: frontmatter는 `yamlScalar`(공통 quoting
  helper, `src/text.ts`), 본문 헤딩·링크 target은 `compactLine`(one-line 화).
  [[mirror-note-drift-needs-every-mutation-site]]와 같은 꼴의 교훈 — "모든 지점" 불변식이다.
- 위조 회귀 테스트는 frontmatter 블록이 아니라 **note 전체 라인**에서 `^state: `를 세야 한다
  (`scripts/verify-offline.mjs`의 R18-T09 step이 그 형태: 정확히 1줄, 값은 store의 것).
