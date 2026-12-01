---
summary: `@huggingface/transformers` v3의 `pipeline` overload union은 strict TypeScript에서 TS2590을 낼 수 있어 feature-extraction 계약으로 좁혀야 한다.
---

`@huggingface/transformers`를 lazy dynamic import로 사용할 때 `transformers.pipeline("feature-extraction", ...)`를 직접 `Promise<LocalEmbeddingPipeline>`로 cast해도 TypeScript가 거대한 overload union을 먼저 계산하며 TS2590을 낼 수 있다.

해결은 `transformers.pipeline` 자체를 먼저 `unknown`을 거쳐 필요한 좁은 factory 시그니처로 한 번만 변환하는 것이다. 이 경계는 task/model/options와 feature-extraction 결과 `data`만 소비하는 코드의 실제 계약을 문서화하며, dynamic import와 runtime 동작은 바꾸지 않는다.
