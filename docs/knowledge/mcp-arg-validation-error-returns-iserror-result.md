---
summary: This MCP SDK converts a tool-argument zod validation failure (InvalidParams McpError) into a `{ isError: true }` CallToolResult — client.callTool RESOLVES instead of throwing, so a "schema must reject" test that only try/catches the call passes vacuously; assert on result.isError + the validation message.
tags: [mcp, sdk, zod, testing, validation]
---
# MCP 인자 검증 실패는 client에서 throw가 아니라 isError 결과로 온다

> 출처: R18-T09 (§P12). `search_lessons`에 4001자 query를 보내는 거부 테스트가
> try/catch만으로는 아무것도 잡지 못해 red였다.

## 사실

- `McpServer`의 CallToolRequest 핸들러는 인자 검증 실패 시
  `McpError(ErrorCode.InvalidParams, "Input validation error: Invalid arguments for tool ...")`를
  throw하지만, 같은 핸들러의 바깥 `catch`가 (UrlElicitationRequired 제외) **모든 에러를**
  `createToolError()`로 감싸 `{ content: [{type:"text", text}], isError: true }` **정상 응답**으로
  바꾼다 (`@modelcontextprotocol/sdk` `dist/cjs/server/mcp.js`).
- 따라서 `Client.callTool`은 reject되지 않고 resolve된다 — 프로토콜 레벨 -32602를 기대하면 틀린다.

## 규칙

- "스키마가 거부해야 한다"는 integration assert는 **양쪽을 다 본다**:
  resolve된 `result.isError` + 메시지(`/validation|invalid/i`), 그리고 (SDK 버전이 바뀌어
  throw하게 될 경우 대비) catch한 에러 메시지. `scripts/verify.mjs`의 R18-T09 assert가 그 형태다.
- 거부된 호출이 핸들러에 진입하지 않았음(=truncate가 아님)은 부수 효과 부재로 증명한다 —
  R18-T09에서는 McpRecall 이벤트 수가 그대로인 것으로 확인.
- 관련: 스키마 자체의 parse 단위 테스트는 여전히 [[mcp-inputschema-is-rawshape-no-refine-no-import]]의
  schemas.ts seam에서 한다 — client 경유 테스트는 "index.ts가 그 스키마를 실제로 쓴다"의 증명용이다.
