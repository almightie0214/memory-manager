---
summary: An Ollama model presence check must resolve a bare name to its :latest tag — base-name prefix matching is a false negative trap that lets a missing-model 404 poison through silently.
tags: [ollama, installer, config, model-resolution]
---

> 출처: R7-T06 — installer extract-model presence warning. `scripts/install-codex-plugin.mjs`
> `extractModelPresent`, `warnIfExtractModelMissing`.

배포 스모크(2026-07-02)에서 기본 추출 모델 `llama3.2` 부재 머신은 매 checkpoint 추출이 404로
죽어 후보 0을 조용히 낳았다(전 checkpoint poison). installer가 이를 설치 시점에 경고하려면
"모델이 로컬 Ollama에 실존하는가"를 판정해야 하는데, 여기 함정이 있다.

`GET {host}/api/tags`가 돌려주는 이름은 **항상 태그가 붙어 있다**(`llama3.2:latest`,
`llama3.2:3b`, `nomic-embed-text:latest`). Ollama 자신의 해석 규칙은:

* **bare name(콜론 없음)** → 암묵적으로 `:latest`. `ollama run llama3.2`는 `llama3.2:latest`가
  pull되어 있어야 동작하고, 없으면 404다.
* **tagged name** → 정확히 그 태그만.

따라서 presence 판정은 이 규칙을 그대로 미러해야 한다:

```js
const wanted = model.includes(":") ? model : `${model}:latest`;
return names.includes(model) || names.includes(wanted);
```

**base-name prefix 매칭(`n.split(":")[0] === model`)은 쓰면 안 된다.** 그건 `llama3.2:3b`만
깔린 머신에서 bare `llama3.2` 설정을 "존재함"으로 오판한다 — 런타임에는 `:latest`가 없어 404가
나는데 경고는 안 뜬다. **이 도구에서 위험한 오답은 false positive(과잉 경고)가 아니라 false
negative(놓친 경고)다** — 놓치면 정확히 방지하려던 조용한 기능 사망을 통과시킨다. 그러니 판정은
느슨하게가 아니라 Ollama 실제 해석과 **동일하게** 짠다.

부수 교훈: installer가 `.mcp.json`에 굽는 env는 MCP 서버에만 닿고 hook엔 안 닿으므로, 새로 굽는
`OLLAMA_EXTRACT_MODEL`의 기본값도 `loadConfig()`의 기본값(`llama3.2`)과 반드시 일치해야
split-brain이 안 난다 — [[installer-mcp-env-must-match-loadconfig-defaults]].
