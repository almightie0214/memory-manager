---
summary: MCP registerTool's inputSchema must be a ZodRawShape (a plain field→ZodType map), so a schema-level `.refine()`/`z.object(...)` can't be passed — cross-field validation lives in the handler as a `{ isError: true }` guard; and because index.ts runs server.connect() at import, schemas must be extracted to a side-effect-free module (schemas.ts) to be parse-tested in verify-offline.
tags: [mcp, zod, testing, schema, index-side-effects]
---
# MCP inputSchema is a raw shape: no top-level refine, and no importing index.ts to test it

> 출처: A7-T05 (설계 `docs/plans/2026-07-04-audit-milestones.md` §A7). 계획서는 "빈 record_failure를 `.refine(i => i.title || i.summary || i.symptom || i.mistake)`로 거부"라고 적었지만, 그 refine을 스키마에 직접 걸 수 없다.

## TL;DR
- `server.registerTool(name, { inputSchema })`의 `inputSchema`는 **ZodRawShape** — `{ field: z.string()... }` 형태의 평면 맵이다. SDK가 내부에서 `z.object()`로 감싼다. 그래서 `.refine()`이 붙은 **ZodObject**나 `z.object({...}).refine(...)`을 넘기면 raw shape가 아니라 타입/런타임이 어긋난다.
- **cross-field 검증(빈 입력 거부 같은 "필드 A 또는 B 중 하나는 있어야")은 스키마가 아니라 핸들러에서** 한다. A7-T05는 `hasFailureContent(input)` 순수 헬퍼로 뽑아 핸들러 진입부에서 검사하고 `{ content: [...], isError: true }`를 반환했다. 계획서의 `.refine(...)`은 *의도*의 서술이지 *구현 위치*의 지정이 아니다.
- **단일 필드 제약(.max/.min/.datetime/.enum)은 여전히 스키마에 직접** 붙는다 — 이들은 ZodType을 반환하므로 raw shape 원소로 유효하다.

## index.ts를 import해서 스키마를 테스트할 수 없다
`src/index.ts`는 top-level에서 `await server.connect(new StdioServerTransport())`를 실행한다 — import하는 순간 stdio 서버가 뜨고 프로세스 stdin을 잡는다. 따라서 `verify-offline.mjs`(MCP client seam 없음, dist 모듈 직접 import 방식)가 스키마를 파싱-테스트하려면 index를 import하면 안 된다.

해결: 스키마·enum·검증 헬퍼를 side-effect 없는 `src/schemas.ts`로 분리하고 index가 거기서 import한다. 테스트는 `dist/schemas.js`를 import해 `z.object(memoryInputSchema).safeParse(...)`로 경계를 직접 친다. 이 분리는 [[zod-schema-field-removal-silently-strips]] 교훈이 요구하는 "스키마-타입 정합을 실제 parse로 증명"하는 seam이기도 하다 — 필드를 더하거나 빼도 조용히 strip되지 않고 parse 결과로 드러난다.

## 확인
`npm run verify:offline`의 "A7-T05 MCP schemas..." 스텝이 회귀 가드다: 빈 failure 거부, `finishStatusValues`에 `active` 부재, content 16k/title 200 캡, offset datetime 수용, failureInputSchema의 repoDir 보존을 한 번에 단언한다.
