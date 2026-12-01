---
summary: Agent-facing recall text is emitted by several MCP tools, so newline/markdown injection fixes must cover buildRecallInjection, begin_turn, self_reflect, and start_task together.
tags: [injection, recall]
---
# Agent-facing recall text has multiple surfaces

> 출처: A1-T04 (설계 docs/plans/2026-07-04-audit-milestones.md §A1). 결론: recalled memory text를 한 줄화할 때 `buildRecallInjection`과 `begin_turn`만 보면 `self_reflect`/`start_task`가 같은 markdown injection 구멍으로 남는다.

## TL;DR

Memory `title`/`action`/`lesson`/`summary`가 worker-facing text에 들어가는 모든 surface를 같이 grep하라.

## 본문

A1-T04의 최초 수정은 context file과 `begin_turn`을 막았지만, review에서 `self_reflect`와
`start_task`도 promoted memory를 그대로 agent-facing markdown에 렌더한다는 점이 드러났다.
이 경로들은 모두 worker가 읽고 따르는 prompt/context이므로 같은 `compactLine` 처리가 필요하다.
