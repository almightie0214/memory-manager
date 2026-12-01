---
summary: npm pack --dry-run --json exposes the final inclusion set, so a gate can validate manifest bin targets and whitelist exclusions without leaving a tarball behind.
---

# `npm pack --dry-run --json`으로 배포 경계를 검증한다

`files` 화이트리스트는 향후 새 파일이 실수로 tarball에 들어가는 것을 막지만, 선언과 실제 npm 수록 규칙이 어긋날 가능성은 남는다. `npm pack --dry-run --json`의 첫 결과는 `files[].path`에 최종 수록 경로를 제공하므로, offline gate에서 다음을 함께 확인한다.

- `package.json`의 각 `bin` 경로(선행 `./` 제거)가 pack 결과에 존재한다.
- 의도한 배포 보조 파일(`hooks/hooks.json`, `integrations/opencode/plugin.ts`)이 존재한다.
- `docs/`, `data*`, `.relay/`, `scripts/` 등 repository-only 경로가 존재하지 않는다.
- `private === true`가 유지된다.

이 방식은 실제 tarball을 남기지 않아 워크트리를 오염시키지 않는다. 실제 `npm run dist` smoke는 `prepack`이 build를 실행하고 tarball을 생성하는지 별도로 확인할 때만 relay tmp 경로에서 실행한다.
