# PR Samurai (`bb-plugin-pr-samurai`)

A lightweight, open-source **bb** plugin for Bushido-guided, conversational, read-only GitHub Pull Request reviews — with inline diff comments, real GitHub App review verdicts (`APPROVE` / `REQUEST_CHANGES` / `COMMENT`), zero webhooks or open ports, and configurable persona presets.

## The Bushido Code of PR Review

Every review performed by **PR Samurai** is governed by five engineering virtues:

| Virtue | Principle | What it means in a PR review |
|---|---|---|
| **Gi** *(Justice / Прямота)* | Evidence over opinion | Every finding cites an exact `file:line` and a concrete failure scenario or violated rule — never stylistic nitpicks without a rule. |
| **Makoto** *(Veracity / Искренность)* | Honest coverage | Every review includes a truthful `Coverage` section stating what was verified and what the blade did not touch. |
| **Yu** *(Courage / Смелость)* | Firm verdicts | Never grants `APPROVE` out of politeness — issues `REQUEST_CHANGES` whenever a real defect stands in the path to `main`, even when debating the Shogun. |
| **Rei** *(Respect / Уважение)* | Judge code, not people | Engages directly in PR dialogue and honestly concedes when the author's counter-argument or trade-off is sound. |
| **Meiyo** *(Honor / Честь ремесла)* | Signal over noise | Never pads a review to look busy — strikes straight to what actually matters. |

---

## Features

- **No webhooks, no public server**: polls open pull requests across all repositories of configured GitHub owners/organizations using bb's native `schedule`, skipping unchanged PRs with zero extra API calls.
- **Two authentication modes**:
  - **GitHub App (recommended)**: local `.pem` private key + built-in `node:crypto` RS256 JWT signing (zero extra crypto dependencies) → posts as `pr-samurai[bot]` (or your app slug) with real `APPROVE`, `REQUEST_CHANGES`, and `COMMENT` statuses.
  - **`gh` CLI fallback**: 1-minute quickstart using your local GitHub CLI session (posts as `COMMENT`).
- **Conversational PR dialogue**: reads prior bot reviews, inline threads, and author replies so you can ask for a specific focus, debate a finding, or request a re-review after fixes.
- **Split GitHub output**:
  - Line-specific findings are posted as **inline PR review comments** validated strictly against unified diff hunks (out-of-hunk lines are relocated to the summary body, plus automatic HTTP `422` fallback so a review is never lost).
  - General/architectural notes, direct conversational reply, verdict, exact 40-char `HEAD` SHA, and `Coverage` are posted in the **overall PR review body**.
- **Security by default (fail-closed)**:
  - `pollingEnabled` starts `false`.
  - `allowedAuthors` is mandatory for polling — while empty, polling refuses to run reviews so external commenters on public repositories cannot burn your quota.
  - Strictly **read-only** at exact `headSha`: PR code is never checked out or executed; untrusted PR text, diffs, comments, and guidance files are framed with per-prompt random nonce delimiters.
  - Idempotent per-PR state (`processedCommentIds`, `lastReviewedSha`, in-flight lock) prevents duplicate reviews.
- **Pluggable review rules**: automatically reads `AGENTS.md` and `CLAUDE.md` from the PR's `headSha`, and optionally loads Castframe review skills (`code-review`, `engineering-review-axes`, `document-review`) based on the diff's file types.
- **Configurable persona & language**: choose between `shogun-samurai`, `calm-sensei`, `neutral-engineer`, or `custom` via `personaPreset` + `customPersonaPrompt`, with `reviewLanguage` (`auto` / `en` / `ru`).

---

## 2-Minute GitHub App Setup (No Webhooks)

1. **Create the App**: open **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**.
   - Name it (e.g. `pr-samurai` or `my-pr-samurai` — its slug becomes your `@<slug>[bot]` mention handle) and set any Homepage URL (such as your repository URL).
2. **Disable Webhooks**: uncheck **Webhook → Active** (PR Samurai polls locally from bb and never needs an inbound URL or open port).
3. **Set minimal Repository permissions**:
   - **Pull requests**: `Read and write`
   - **Issues**: `Read and write`
   - **Contents**: `Read-only`
   - Leave everything else `No access`.
4. **Generate a Private Key**: on the app's settings page, copy the **App ID**, click **Generate a private key**, and save the `.pem` file somewhere private on your machine (outside any git repository, e.g. `~/.config/bb-plugin-pr-samurai/app.pem`).
5. **Install the App**: click **Install App** in the sidebar and install it on your account or organization (all repositories or selected repositories).

Then configure the plugin in **bb → Settings → Installed plugins → PR Samurai** (or via `bb plugin config`):

```bash
bb plugin config pr-samurai set authMode github-app
bb plugin config pr-samurai set appId 123456
bb plugin config pr-samurai set privateKeyPath "~/.config/bb-plugin-pr-samurai/app.pem"
bb plugin config pr-samurai set owners "your-github-username"
bb plugin config pr-samurai set allowedAuthors "your-github-username"
bb pr-samurai test-auth
bb plugin config pr-samurai set pollingEnabled true
```

> **Quickstart with `gh` CLI (1 minute):** if you already ran `gh auth login`, skip the GitHub App and run:
> ```bash
> bb plugin config pr-samurai set authMode gh-cli
> bb plugin config pr-samurai set owners "your-github-username"
> bb plugin config pr-samurai set allowedAuthors "your-github-username"
> bb pr-samurai test-auth
> ```
> In `gh-cli` mode, all reviews are published as `COMMENT`.

---

## Persona Presets, Triggers & Language

### Persona presets (`personaPreset` + `customPersonaPrompt`)

- **`shogun-samurai`** *(default)* — noble samurai standing watch at the gates of `main`; addresses the author respectfully as **«Сёгун»** (Russian) or **“Shogun”** (English); concise, sharp, and grounded in evidence without theatrical clownery.
- **`calm-sensei`** — composed, restrained senior mentor explaining trade-offs and asking incisive questions.
- **`neutral-engineer`** — plain, direct staff-engineer prose with no samurai imagery or honorifics, keeping the same Bushido evidence discipline.
- **`custom`** — replaces the preset voice with your `customPersonaPrompt` (while keeping the Bushido evidence rules). When `customPersonaPrompt` is non-empty alongside a built-in preset, it is appended as additional style guidance.

### Trigger patterns (`triggerPatterns`, one per line)

Default:

```text
@pr-samurai
@bot
```

You can add custom `@aliases`, plain phrases (case-insensitive), or `/regex/flags`:

```text
@pr-samurai
@bot
/^(please\s+)?review(\s+this)?\b/i
/перепроверь|посмотри/i
```

- `@pr-samurai` and any `@handle` line match case-insensitively with mention boundaries (including optional `[bot]` suffix, without false-matching `@pr-samurai-other`).
- `@bot` expands automatically to your resolved GitHub App slug (or `botLogin`).

### Review language (`reviewLanguage`)

- `auto` *(default)*: replies in Russian when the triggering comment (or `--focus`, or PR title/body for bare `@pr-samurai` mentions) is in Russian, and in English otherwise.
- `en` / `ru`: always review in the chosen language.

---

## CLI Commands

```bash
# Verify GitHub App JWT + installations (or live gh CLI auth)
bb pr-samurai test-auth

# Inspect readiness, fail-closed allowlist, persona preset, active runs, and recent reviews
bb pr-samurai status

# Review one PR on demand (supports full URL or owner/repo#number)
bb pr-samurai review https://github.com/owner/repo/pull/42
bb pr-samurai review owner/repo#42 --dry-run --focus "check auth edge cases" --language en

# Run a single polling pass immediately
bb pr-samurai poll --dry-run
bb pr-samurai poll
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
| `triggerPatterns` | `@pr-samurai` / `@bot` | Newline-separated trigger rules (`@pr-samurai`, `@bot`, custom `@handles`, plain text, or `/regex/flags`). |
| `reviewOnOpen` | `false` | Auto-review non-draft PRs by `allowedAuthors` once per new `headSha`. |
| `personaPreset` | `shogun-samurai` | `shogun-samurai`, `calm-sensei`, `neutral-engineer`, or `custom`. |
| `customPersonaPrompt` | `""` | Optional extra style prompt (appended to preset, or replaces preset voice when `personaPreset=custom`). |
| `reviewLanguage` | `auto` | `auto`, `en`, or `ru`. |
| `projectId` | _(personal / first project)_ | BB project where hidden reviewer threads are spawned. Prefer bb's Personal project or a dedicated empty/scratch project for strongest isolation. |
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
