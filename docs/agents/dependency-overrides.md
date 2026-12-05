# Dependency overrides

## Backend

This table records why each backend dependency override exists and when it can
be removed. Earlier override reviews are recorded in
[#1909](https://github.com/blur88/erp2/issues/1909),
[#1912](https://github.com/blur88/erp2/issues/1912), and
[#1933](https://github.com/blur88/erp2/issues/1933). Use the exact key from
[`backend/package.json`](../../backend/package.json) in backticks. For each nested
key, put the full path in backticks, with ` → ` between keys. Give every row a
reason and removal condition so the CI checker can validate coverage.

Scope new nested overrides to the parent major verified for the workaround
(for example, `test-exclude@7`). Record the rationale in the row if you use a
broader scope.

For any new or edited removal condition that depends on API compatibility, name
the committed spec to run with the override removed. Follow step 4 of the
[dependency update workflow](dependency-updates.md#dependency-updates) for
consumer coverage. If the condition depends only on the resolved tree or an
advisory, name the check that demonstrates it, such as `npm explain <package>`
for the resolved tree or `npm audit` for an advisory.

| Override | Reason | Removal condition |
|---|---|---|
| `glob` | Keeps deprecated transitive glob releases out of the tree and bounds future resolution to a reviewed major. | Parents' own supported ranges resolve maintained versions without a global override, with compatible APIs for every consumer. |
| `exceljs` | Scopes the ZIP reader and UUID overrides to ExcelJS's dependency tree. | Remove this scope once both nested overrides can be removed. |
| `exceljs → unzipper` | ExcelJS 4.4.0 declares `unzipper@^0.10.11`, which pulls in fstream → rimraf@2. For wildcard removal, rimraf@2 calls glob as a function. The globally overridden glob lacks that API ([#1912](https://github.com/blur88/erp2/issues/1912)). `unzipper@0.12.5` drops fstream and supports the `Parse({ forceStream: true })` API used by ExcelJS's `WorkbookReader`. | Remove when ExcelJS's declared range resolves to an unzipper version without fstream and the export round-trip and streaming-read tests pass with the override removed. |
| `exceljs → uuid` | Keeps the legacy UUID release declared by ExcelJS out of its dependency tree. The extended conditional-formatting transform uses the `v4()` export. | ExcelJS resolves a maintained, patched UUID release and its extended conditional-formatting transform still generates a UUID. |
| `multer` | Forces the patched upload implementation into Nest's platform-express dependency tree, where a direct dependency bump alone can leave a vulnerable nested copy. | Every parent's own range resolves an acceptable patched multer without the override. Keep the direct pin and override aligned while it remains. |
| `body-parser` | Pins Express/Nest's transitive parser resolution. [#1908](https://github.com/blur88/erp2/pull/1908) records advancing the older override because it blocked audit fixes; the original addition was a version bump without a recorded advisory. | All parents' own ranges resolve acceptable patched versions without the override. |
| `qs` | Forces patched query parsing across Express, body-parser and superagent, including the fix for GHSA-q8mj-m7cp-5q26. | Every parent's own range resolves a patched qs without the override, with no vulnerable nested copies remaining. |
| `@nestjs/mapped-types` | Resolves the class-validator peer mismatch recorded in [#286](https://github.com/blur88/erp2/issues/286) and keeps direct and transitive Nest dependencies aligned. | The direct dependency and Swagger's transitive dependency resolve compatible mapped-types and class-validator peers without intervention or peer-bypass flags. |
| `tar` | Pins a patched tar 7 release for transitive archive handling. | Every consumer's declared range resolves a patched tar release without the override. |
| `js-yaml` | The global pin resolves `5.4.2`, below Swagger's declared `5.5.0`. The override was kept to avoid restoring the `3.x` copy requested by NYC's config loader. [#1333](https://github.com/blur88/erp2/issues/1333) | Align with Swagger's declared version after checking NYC's YAML loader and Swagger's YAML output. Remove the global override when the tree can also avoid the legacy NYC copy without it. |
| `path-to-regexp` | Keeps a patched route parser in the Express dependency tree ([#205](https://github.com/blur88/erp2/issues/205)). | Every consumer resolves a patched release and the app's routes register and match without the override. |
| `lodash` | Requires a patched lodash release throughout the backend tree. | Every consumer's declared range resolves a patched lodash release without the override. |
| `picomatch` | Forces patched glob matching for transitive consumers ([#209](https://github.com/blur88/erp2/issues/209)). | Every consumer resolves a patched release and its pattern matching works without the override. |
| `ws` | Keeps a patched WebSocket implementation in the Socket.IO dependency tree. | Every consumer resolves a patched release and WebSocket upgrades and broadcasts work without the override. |
| `test-exclude@7` | Scopes the minimatch override to the coverage file filter. | Remove this scope when the nested override can be removed. |
| `test-exclude@7 → minimatch` | Resolves a patched release for [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) in coverage file selection. | With the override removed, verify that `npm explain minimatch` shows a patched resolution for this consumer and that `backend/test/unit/dependency-test-exclude.spec.ts` passes. |
| `typeorm` | Scopes the ioredis override to TypeORM's optional query cache peer. | Remove this scope when the ioredis override can be removed. |
| `typeorm → ioredis` | Uses the backend's direct ioredis range for TypeORM's optional peer to keep production pruning compatible with the backend's ioredis major. | TypeORM's peer range accepts the backend's ioredis version and production pruning succeeds without the override. |

[The compatibility allowlist](../../backend/scripts/dependency-override-allowlist.json)
matches the parent name and version, dependency, original range and resolved
version. Use step 4 of the [dependency update workflow](dependency-updates.md#dependency-updates)
to verify each proposed exception, including scoped overrides. Record why the
parent's APIs remain compatible in the entry's `reason`, and set its `spec` to
the committed compatibility spec that exercises that consumer, as a path
relative to `backend/`. Exceptions may share a spec that exercises each of their
consumers. The checker rejects a missing, invalid, untracked or nonexistent
spec, and any spec outside the backend Jest suite (`roots` and `testRegex` in
`backend/package.json`). Run it with `cd backend && npm run check:overrides`.

See [AGENTS.md](../../AGENTS.md#change-scoped-verification-required-before-pr)
for verification requirements.

## Frontend

The frontend uses the same authoritative checker and exact exception policy.
Its [exception allowlist](../../frontend/scripts/dependency-override-allowlist.json)
records the verified exception. Run `cd frontend && npm run check:overrides`.
The command reuses the backend checker, reads only this section, and loads the
installed Vitest configuration and test discovery for all projects in
`frontend/vite.config.ts`. Exception
specs must be tracked files discovered by that configuration; use paths relative
to `frontend/`. Exact exception matching and consumer coverage follow the same
policy described in the [Backend section](#backend).

| Override | Reason | Removal condition |
|---|---|---|
| `ws` | Pins 8.23.1 to patch [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr); engine.io-client 6.6.8 still declares `~8.21.0`, whose latest resolution is affected. Its NodeWebSocket APIs are covered by `frontend/src/test/dependency-ws.test.ts`. | Remove when all consumers’ own ranges resolve ws 8.23.0 or later, `npm audit` reports no affected ws, and `frontend/src/test/dependency-ws.test.ts` passes without the override. Remove the exact exception at the same time. |

Removed overrides and the checks to run before reintroducing them:

| Former override | Original reason | Replacement verification |
|---|---|---|
| eslint-plugin-react-hooks | Aligned the plugin with the direct 7.1.1 pin. | The direct pin already selects 7.1.1; `npm explain eslint-plugin-react-hooks` and `npm run lint` verify resolution and use. |
| flatted | Patched prototype pollution (GHSA-rf6f-7fwh-wjgh) with 3.4.2. | Consumers now resolve patched 3.6.0 within their declared ranges; check `npm explain flatted`, `npm audit`, and `src/test/dependency-flatted.test.ts` (flat-cache persistence and Vitest HTML reporting). |
| rolldown | Commit 5c2515752 records an axios CJS default-export workaround for 1.0.0-rc.17; historical reproduction is not established here. | Vite now resolves its supported Rolldown range; run `src/test/dependency-vite.test.ts`, which verifies the current ESM import and executes the bundled application auth client’s creation and request dispatch, and `npm run build`. This demonstrates current compatibility, not reproduction of the historical CJS defect. Vite remains at 8.3.8; Vite 8.4.x has not been tested in this issue. |

For future override rows, use the [Backend documentation format](#backend).
Historical rows above do not cover a newly retained override.
