# PR Reviewer (bb plugin)

A lightweight, open-source **bb** plugin for conversational, read-only GitHub Pull Request reviews — with inline diff comments, real GitHub App review verdicts (`APPROVE` / `REQUEST_CHANGES` / `COMMENT`), no webhooks or open ports, and a configurable reviewer persona.

## Features

- **No webhooks, no public server**: polls open pull requests across all repositories of configured GitHub owners/organizations using bb's native `schedule`.
- **Two authentication modes**:
  - **GitHub App (recommended)**: local `.pem` private key + `node:crypto` RS256 JWT signing (zero extra crypto libraries) → posts as `<your-app>[bot]` with real `APPROVE`, `REQUEST_CHANGES`, and `COMMENT` statuses.
  - **`gh` CLI fallback**: 1-minute quickstart using your local GitHub CLI session (posts as `COMMENT`).
- **Conversational PR dialogue**: reads prior bot reviews, inline threads, and author replies so you can ask for a specific focus, discuss trade-offs, push back on a finding, or request a re-review after fixes.
- **Split GitHub output**:
  - Line-specific findings are posted as **inline PR review comments** validated strictly against unified diff hunks (any finding outside a diff hunk is automatically relocated to the summary body so GitHub never fails with `422`).
  - General/architectural notes, direct conversational reply, verdict, exact 40-char `HEAD` SHA, and `Coverage` are posted in the **overall PR review body**.
- **Security by default (fail-closed)**:
  - `pollingEnabled` starts `false`.
  - `allowedAuthors` is mandatory for polling — if empty, polling refuses to run reviews so external users on public repositories cannot burn your quota.
  - Strictly **read-only** at exact `headSha`: PR code is never checked out or executed; PR text, diffs, and comments are framed as untrusted data.
  - Idempotent per-PR state (`processedCommentIds` + in-flight lock) prevents duplicate reviews.
- **Pluggable review rules**: automatically reads `AGENTS.md` and `CLAUDE.md` from the PR's `headSha`, and optionally loads Castframe review skills (`code-review`, `engineering-review-axes`, `document-review`) based on the diff's file types.
- **Configurable voice & language**: customize `triggerPatterns` (`@bot`, plain text, or `/regex/flags`), `persona`, and `reviewLanguage` (`auto`, `en`, `ru`).

---

## 2-Minute GitHub App Setup (No Webhooks)

1. **Create the App**: open **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**.
   - Give it a name (its slug becomes your `@<slug>[bot]` mention handle) and any Homepage URL (e.g. your repository URL).
2. **Disable Webhooks**: uncheck **Webhook → Active** (this plugin polls locally from bb and never needs an inbound URL or open port).
3. **Set minimal Repository permissions**:
   - **Pull requests**: `Read and write`
   - **Issues**: `Read and write`
   - **Contents**: `Read-only`
   - Leave everything else `No access`.
4. **Generate a Private Key**: on the app's settings page, copy the **App ID**, click **Generate a private key**, and save the downloaded `.pem` file somewhere private on your machine (outside any git repo, e.g. `~/.config/bb-pr-reviewer/app.pem`).
5. **Install the App**: click **Install App** in the sidebar and install it on your account or organization (all repositories or selected repositories).

Then configure the plugin in **bb → Settings → Installed plugins → PR Reviewer** (or via `bb plugin config`):

```bash
bb plugin config pr-reviewer set authMode github-app
bb plugin config pr-reviewer set appId 123456
bb plugin config pr-reviewer set privateKeyPath "~/.config/bb-pr-reviewer/app.pem"
bb plugin config pr-reviewer set owners "your-github-username"
bb plugin config pr-reviewer set allowedAuthors "your-github-username"
bb pr-reviewer test-auth
bb plugin config pr-reviewer set pollingEnabled true
```

> **Quickstart with `gh` CLI (1 minute):** if you already have `gh auth login`, skip the GitHub App and run:
> ```bash
> bb plugin config pr-reviewer set authMode gh-cli
> bb plugin config pr-reviewer set owners "your-github-username"
> bb plugin config pr-reviewer set allowedAuthors "your-github-username"
> bb pr-reviewer test-auth
> ```
> In `gh-cli` mode, all reviews are published as `COMMENT`.

---

## Trigger Patterns, Persona & Language Examples

### Trigger patterns (`triggerPatterns`, one per line)

```text
@bot
/^(please\s+)?review(\s+this)?\b/i
/re-?check\b/i
```

- `@bot` expands automatically to `@<your-app-slug>` and `@<your-app-slug>[bot]` with mention boundaries.
- `/pattern/flags` is evaluated as a regular expression.
- Any other line is matched as a case-insensitive substring.

### Reviewer persona (`persona`)

```text
You are a concise, pragmatic staff engineer. Speak directly like a trusted teammate:
highlight real bugs, security risks, and missing edge cases with concrete scenarios,
acknowledge intentional trade-offs, and skip stylistic nitpicks.
```

### Review language (`reviewLanguage`)

- `auto` (default): replies in Russian when the triggering comment (or PR description) is written in Russian, and in English otherwise.
- `en` / `ru`: always review in the chosen language.

---

## CLI Commands

```bash
# Check GitHub App JWT + installations (or gh CLI identity)
bb pr-reviewer test-auth

# Inspect readiness, fail-closed allowlist, active runs, and recent reviews
bb pr-reviewer status

# Review one PR on demand (supports full URL or owner/repo#number)
bb pr-reviewer review https://github.com/owner/repo/pull/42
bb pr-reviewer review owner/repo#42 --dry-run --focus "check auth edge cases" --language en

# Run a single polling pass immediately
bb pr-reviewer poll --dry-run
bb pr-reviewer poll
```

---

## Settings Reference

| Setting | Default | Description |
|---|---|---|
| `authMode` | `github-app` | `github-app` (APPROVE / REQUEST_CHANGES / COMMENT) or `gh-cli` (COMMENT only). |
| `appId` | `""` | GitHub App numeric ID. |
| `installationId` | `""` | Optional installation ID; auto-discovered per owner/repo when empty. |
| `privateKeyPath` | `""` | Local path to the `.pem` private key (supports `~`). |
| `privateKeyPem` | _(secret)_ | Optional secret setting alternative to `privateKeyPath` (stored in bb's `0600` secrets dir). |
| `botLogin` | `""` | Optional handle override without `@` or `[bot]`. Auto-discovered when empty. |
| `pollingEnabled` | `false` | Enables scheduled polling. |
| `pollIntervalMinutes` | `2` | Minimum minutes between scheduled poll passes (`1`–`60`). |
| `owners` | `""` | Comma/newline-separated GitHub owners or organizations to poll. |
| `includeRepos` | `""` | Optional `owner/repo` allowlist. |
| `ignoreRepos` | `""` | Optional `owner/repo` denylist. |
| `allowedAuthors` | `""` | **Required for polling (fail-closed)**: GitHub logins allowed to trigger reviews. |
| `triggerPatterns` | `@bot` | Newline-separated trigger rules (`@bot`, plain text, or `/regex/flags`). |
| `reviewOnOpen` | `false` | Auto-review non-draft PRs by `allowedAuthors` once per new `headSha`. |
| `persona` | _(senior engineer)_ | Reviewer tone and conversational style instructions. |
| `reviewLanguage` | `auto` | `auto`, `en`, or `ru`. |
| `projectId` | _(personal / first project)_ | BB project where hidden reviewer threads are spawned. For strongest isolation, select bb's Personal project or a dedicated empty/scratch project (defaults to Personal when available). |
| `providerId` | `""` | Optional BB agent provider override. |
| `model` | `""` | Optional model override. |
| `reasoningLevel` | `""` | Optional reasoning level override (e.g. `medium`, `high`). |
| `castframePath` | `""` | Optional local Castframe checkout path for loading review method skills. |
| `maxConcurrency` | `2` | Maximum parallel reviewer threads (`1`–`8`). |
| `reviewTimeoutSeconds` | `300` | Timeout per reviewer thread (`30`–`1800`). |
| `maxDiffBytes` | `120000` | Diff size cap per prompt (`16384`–`500000`); overflow is noted in Coverage. |
| `autoArchiveThreads` | `true` | Archive and stop hidden reviewer threads right after completion. |

---

## Development

```bash
npm install
npm run typecheck
npm test
npm run build   # runs `bb plugin build`
```

Install locally into bb:

```bash
bb plugin install .
```

## License

MIT
