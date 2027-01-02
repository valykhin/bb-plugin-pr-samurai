---
name: pr-samurai
description: Run, test, or inspect the PR Samurai bb plugin for Bushido-guided, conversational, read-only GitHub PR reviews with inline diff comments.
---

# PR Samurai plugin

Use `bb pr-samurai` to run on-demand GitHub PR reviews, trigger a poll pass, verify GitHub App or `gh` CLI authentication, or check recent review runs.

## Commands

- `bb pr-samurai config [--set key=value] [--json]` — inspect or update PR Samurai settings (`authMode`, `repositories`, `allowedAuthors`, `pollingEnabled`, `pollIntervalMinutes`, `reviewOnOpen`, `triggerPatterns`, `personaPreset`, `customPersonaPrompt`, `reviewLanguage`, `reviewContextMode`, `castframePath`).
- `bb pr-samurai setup-app [--name <name>] [--org <org>] [--port <n>] [--status|--stop] [--json]` — launch the 1-click GitHub App Manifest Flow (saves `.pem` locally with `0600` permissions and updates bb plugin settings automatically).
- `bb pr-samurai test-auth [--json]` — verify GitHub App JWT/installations or `gh` CLI authentication without posting to GitHub.
- `bb pr-samurai status [--json]` — show auth mode, polling readiness, fail-closed `allowedAuthors` state, persona preset, active concurrency, and recent runs.
- `bb pr-samurai poll [--dry-run] [--json]` — run one immediate polling pass across configured owners/repos. Still enforces `allowedAuthors` fail-closed policy.
- `bb pr-samurai review <PR_URL|owner/repo#number> [--async] [--dry-run] [--focus "<text>"] [--language auto|en|ru] [--context local-checkout|diff-only] [--json]` — run a read-only review on a single pull request. Pass `--async` (mutually exclusive with `--dry-run`) to start or attach to an in-flight server-side review and immediately receive `{ reviewId, status, threadId, pr, headSha, reused }` with `--json`, then poll `bb pr-samurai status --json`. In-flight reviews are detached from CLI client timeouts/disconnects.

## Operating constraints

- **Strictly read-only**: reviews inspect the PR at `headSha` (via a hardened single-use detached worktree in `local-checkout` mode, or API diff in `diff-only` mode) plus `AGENTS.md`/`CLAUDE.md` fetched from the trusted `baseSha`. Untrusted PR code is never executed; `diff-only` threads default to bb's Personal project while `local-checkout` requires a standard project to mount the isolated worktree.
- **Fail-closed polling**: scheduled polling and `poll` refuse to review PRs while `allowedAuthors` is empty so external commenters on public repositories cannot consume model quota.
- **GitHub App vs `gh` CLI**: GitHub App mode publishes real `APPROVE`, `REQUEST_CHANGES`, and `COMMENT` statuses as `<app>[bot]`. `gh` CLI fallback publishes `COMMENT`.
- **Safe defaults**: automatic polling is enabled by default (`pollIntervalMinutes: 2`), but stays strictly fail-closed until GitHub credentials, `repositories`, and `allowedAuthors` are configured.
