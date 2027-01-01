# Test Execution Report — PR Samurai (`bb-plugin-pr-samurai`)

Factual test evidence against [`test-plan.md`](test-plan.md). Facts only — release/acceptance
verdicts are kept separate.

## Execution Metadata

- **Date (UTC):** `2027-01-01`
- **Branch:** `feat/initial-mvp`
- **Code HEAD SHA verified:** `716da6f01c8645776b62e3dc0fef4bee5713db3f`
- **Host runtime:** Windows · BB `0.52.0` (`@get-bb/plugin-sdk@0.6.255`) · Node `v24.23.0` (Electron runtime)

## Summary Counts

- **Passed:** 14 / 14 (`TC-001`–`TC-014`, **including live 1-click GitHub App connection + real `APPROVED` status from `@pr-samurai-bot[bot]`!**)
- **Failed:** 0
- **Defects found during L3 execution & fixed before re-test:** 3 parser schema-drift defects (`string` coverage, synonym keys in `earlierComments`, and object-keyed `fiveAxisSummary`, fixed in `e038390`, `5ff394e`, `716da6f`) + 6 self-review reliability defects in `src/github-app-setup.ts`, `app.tsx`, and `server.ts` (fixed in `e038390` & `716da6f`).

## Evidence Table

| TC ID | Level | Status | Recorded Facts & Measurements |
|---|---|---|---|
| `TC-001` | L1 + L2 | **PASS** | Automated `tests/plugin-integration.test.ts` (`0` spawns on empty `allowedAuthors`) + `tests/rules-and-prompt.test.ts` (`allowedAuthors="@, @@@"` → `[]`). Live BB CLI `bb pr-samurai poll --dry-run --json` exited `1` with code `polling_not_configured` and fail-closed message. |
| `TC-002` | L1 | **PASS** | `tests/trigger-and-dialogue.test.ts` (8/8 passed, `8 ms`): non-allowlisted commenter returns `null`; mixed-case allowlisted login matches. |
| `TC-003` | L1 | **PASS** | `tests/rules-and-prompt.test.ts` (9/9 passed, `31 ms`): distinct 12-hex-char per-prompt nonce delimiters verified; `tests/github-client-and-parser.test.ts` verified `AGENTS.md` loaded strictly at `baseSha`, never `headSha`. |
| `TC-004` | L1 | **PASS** | `tests/github-auth.test.ts` (5/5 passed, `127 ms`): RS256 JWT signature verified against matching 2048-bit RSA public key; malformed PEM error omits secret bytes. |
| `TC-005` | L1 + L2 | **PASS** | Live BB RPC `prepareAppSetup` exited `0` for both `{ appName, origin }` and `{ origin }`, returning `redirectUrl: https://brainlab.getbb.app/api/v1/plugins/pr-samurai/http/github-app/callback` and `hook_attributes.active: false`. Live HTTP `GET http://127.0.0.1:38886/api/v1/plugins/pr-samurai/http/github-app/callback?code=abc&state=forged` returned HTTP `400`. |
| `TC-006` | L1 | **PASS** | `tests/github-app-setup.test.ts` (4/4 passed, `103 ms`): loopback manifest flow validated CSRF `state`, wrote `.pem` (`0600`), emitted `0` PEM bytes in HTML/status JSON, rejected non-`http(s)` `publicUrl` synchronously, cancelled `closeTimer` on rapid restart, and closed keep-alive sockets in `< 1000 ms`. |
| `TC-007` | L1 | **PASS** | `tests/plugin-integration.test.ts` (4/4 passed, `123 ms`): concurrent `tryClaimReview` yielded `[false, true]`; duplicate `open:<headSha>` rejected with `sha_already_reviewed`; unchanged second poll made `0` extra comment/diff requests. |
| `TC-008` | L1 | **PASS** | `tests/diff-hunks.test.ts` (3/3 passed, `13 ms`) + `tests/github-client-and-parser.test.ts` (16/16 passed, `21 ms`): out-of-hunk lines relocated to body; HTTP `422` triggered retry with `comments: []` and `inlineMovedToBody === 1`; all real L3 JSON variants (string `coverage`, null optionals, `{ id, area, status, evidence }` in `earlierComments`, object-keyed `fiveAxisSummary`, bare JSON without fences) parse with `rawFallback: false`. |
| `TC-009` | L1 | **PASS** | `tests/rules-and-prompt.test.ts` verified initial 5-axis mode (`fiveAxisSummary`) vs follow-up dialogue mode (`earlierComments`) even with `35` newer comments beyond the 30-entry dialogue window. |
| `TC-010` | L1 + L2 | **PASS** | `bunx tsc -p .` exited `0`; `vitest` **7/7 files, 49/49 tests** (`1.26 s`); `bb plugin build .` exited `0` (`dist/server.js`, `dist/app.js`, `dist/app.css`); `bb plugin types --check .` exited `0`; `experimental_scanPublicSdkOnly` reported `0` violations; `bb plugin reload pr-samurai` exited `0`; live RPCs `getSettingsPanelState`, `listProviderModels` (`8` live models for `antigravity-plus`; clean error string for uninstalled `codex`), and `saveModelConfig` (save + reset) all exited `0`. |
| `TC-011` | L1 | **PASS** | `tests/rules-and-prompt.test.ts` verified `parseCastframeSource` across SemVer tags, `main`, `owner/repo@ref`, GitHub URLs, and local paths; second remote fetch hit cache (`0` extra HTTP calls); `404` degraded cleanly with warning. |
| `TC-012` | L1 | **PASS** | `tests/github-auth.test.ts` verified caller 1 `AbortSignal` cancellation did not fail concurrent caller 2 (`fetchCalls === 1`); hung `fetchImpl` aborted cleanly at `requestTimeoutMs: 40`. |
| `TC-013` | L2 | **PASS** | Live `bb pr-samurai test-auth --json` (`gh-cli`) exited `0` (`ok: true`, `login: "valykhin"`). Live `bb pr-samurai poll --dry-run --json` exited `0` (`reposScanned: 1`, `prsChecked: 1`, `reviewsTriggered: 0`, `errors: []`). Live `--dry-run` review on PR #1 (`1b95a6d`) completed in `1m56s` (`4` inline comments, 5-axis table, severity table, collapsible `<details>` Coverage, `0` leaked threads). |
| `TC-014` | L3 | **PASS** *(GitHub App + `gh-cli`)* | Full live E2E verified on `valykhin/bb-plugin-pr-samurai#1`: (1) `gh-cli` multi-round dialogue + 3 idempotency polls (`reviewsTriggered: 0, errors: []`), surfacing and closing 2 parser schema bugs (`e038390`, `5ff394e`) + 5 self-review bugs (`e038390`); (2) **Live 1-click GitHub App setup inside BB Settings UI** (zero ports exposed) connected `@pr-samurai-bot[bot]` (`App ID 6498705`, `installation #200277611`), `bb pr-samurai test-auth` exited `0` (`ok: true`), background cron automatically picked up `#issuecomment-8288415388` across `38` repos while atomic concurrency lock prevented duplicate trigger from manual `poll`; (3) Final parser hardening (`716da6f`) verified live: **`@pr-samurai-bot[bot]` (`type: Bot`) posted real GitHub Review state `APPROVED`** (`#pullrequestreview-6585441479`) at exact SHA `716da6f01c8645776b62e3dc0fef4bee5713db3f` in `42 s` (`RAW_FALLBACK=False`, collapsible `<details>` Coverage, hidden marker present, `0` leaked threads). |
