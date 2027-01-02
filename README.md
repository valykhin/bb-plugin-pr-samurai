<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
    <img src="assets/hero-light.svg" alt="PR Samurai — Conversational, read-only GitHub PR reviewer for bb" width="960">
  </picture>
</p>

<p align="center">
  <strong>Conversational, read-only GitHub PR reviewer for <a href="https://getbb.app">bb</a> — inline diff comments, real GitHub App verdicts, zero webhooks, fail-closed by default.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-1B6846" alt="MIT License">
  <img src="https://img.shields.io/badge/node-%3E%3D22-111315" alt="Node 22+">
  <img src="https://img.shields.io/badge/bb%20SDK-%3E%3D0.6.255-B82923" alt="bb Plugin SDK 0.6.255+">
</p>

<p align="center">
  <a href="#quick-start-2-minutes">Quick Start</a> ·
  <a href="#github-app-setup-1-click-or-manual-no-webhooks">GitHub App</a> ·
  <a href="#the-bushido-code">Bushido Code</a> ·
  <a href="#security-permissions--cost">Security</a> ·
  <a href="#cli--settings-reference">Reference</a>
</p>

---

### What a review dialogue looks like

*(Illustrative PR conversation transcript showing inline hunk feedback, a follow-up fix commit, and final approval.)*

> **@author** on PR `#42`:
> `@pr-samurai please check the token cache handling.`
>
> **@pr-samurai[bot]** — `REQUEST_CHANGES` · `HEAD: 19c52c080c47ac60b8a76597302ae84c88c1e7bf`
>
> Inline on `src/github-client.ts:665` (`RIGHT`):
> > **[limited]** `testAuth()` reads `this.cachedLogin` on the reused client instance, so after `gh auth logout` or `gh auth switch` it still returns `OK` without querying `gh api user`. Pass `{ bypassCache: true }` and clear `this.cachedLogin` on failure.
>
> General comment:
> > @author, strong foundation, yet like newly forged steel needing a final pass on the stone, this PR needs one targeted fix before `main`.
> >
> > **Verdict:** `needs_changes` · **HEAD:** `19c52c080c47ac60b8a76597302ae84c88c1e7bf`
> > **Findings:** `limited`: 1
> >
> > | Severity | Location | Finding |
> > |---|---|---|
> > | **`limited`** | `src/github-client.ts:665` (inline) | `testAuth()` reads a stale cached login after logout — pass `{ bypassCache: true }` |
> >
> > **Five-Axis Summary** *(on initial pass)* + collapsible `<details>` **Coverage**.
>
> **@author** (after pushing fix commit `f6cec76`):
> `@pr-samurai fixed with bypassCache and added a regression test — ready for another look.`
>
> **@pr-samurai[bot]** — `APPROVE` · `HEAD: f6cec76b3f771ae53d548c624fac6704421e2bc2`
> > @author, fine craft — like well-tempered steel, this PR holds its edge cleanly. The earlier finding is resolved; the gates to `main` are open (`can_merge`).

---

## The Bushido Code

Every review — regardless of persona preset — follows five evidence-based virtues:

| Virtue | Principle | Behavior in PR reviews |
|---|---|---|
| **Gi** *(Justice)* | Evidence over taste | Every finding names an exact `file:line` and concrete failure scenario or violated rule — no undocumented style nitpicks. |
| **Makoto** *(Veracity)* | Honest coverage | Always reports what was checked and what was not inspected (truncated files, binary files, unexecuted tests). |
| **Yu** *(Courage)* | Firm verdicts | Never grants `APPROVE` out of politeness — issues `REQUEST_CHANGES` whenever a real defect blocks `main`. |
| **Rei** *(Respect)* | Judge code, not people | Engages directly in PR dialogue and concedes honestly when the author's counter-argument or trade-off is sound. |
| **Meiyo** *(Honor)* | Signal over noise | Never pads reviews to look busy; focuses on real defects, risks, and missing tests. |

---

## Quick Start (2 minutes)

### Prerequisites

- **bb** `>= 0.50.0` (Plugin SDK `>= 0.6.255`) and **Node.js** `>= 22.0.0`
- Either a personal **GitHub App** (recommended: real `APPROVE` / `REQUEST_CHANGES` statuses) or an authenticated local **`gh` CLI** (`COMMENT`-only fallback)

### 1. Install the plugin into bb

```bash
bb plugin install https://github.com/valykhin/bb-plugin-pr-samurai
# Or from a local checkout:
bb plugin install .
```

### 2. Configure auth and run your first dry-run

**Fastest check with `gh` CLI (1 minute, `COMMENT` only):**

```bash
bb pr-samurai config --set authMode=gh-cli
bb pr-samurai config --set repositories=your-github-username
bb pr-samurai config --set allowedAuthors=your-github-username
bb pr-samurai test-auth
bb pr-samurai review your-org/your-repo#42 --dry-run
```

Expected output from `bb pr-samurai test-auth`:

```text
Auth mode: gh-cli
Status: OK
Identity: your-github-username
Detail: Authenticated via gh CLI as @your-github-username (fallback mode: reviews are posted as COMMENT).
```

---

## GitHub App Setup (1-click or manual, no webhooks)

Use a personal GitHub App so reviews post as `pr-samurai[bot]` (or your custom app slug) with real **`APPROVE`**, **`REQUEST_CHANGES`**, and **`COMMENT`** statuses — without exposing any permanent port or webhook URL.

### Option A — 1-click setup inside BB Settings (recommended)

Open **bb → Settings → Installed plugins → PR Samurai → 1. Connect GitHub** and click **Connect GitHub App (1-click)**:

1. GitHub opens with minimal permissions (`Contents: read`, `Issues: write`, `Pull requests: write`) and `Webhook: off` pre-filled.
2. Confirm creation — GitHub redirects straight back to bb (`/api/v1/plugins/pr-samurai/http/github-app/callback`) with **no extra port or tunnel required**.
3. PR Samurai saves the `.pem` key (`0600` under `~/.bb/secrets/`), connects the app automatically, pre-fills your GitHub handle in **2. Watch Repositories**, and gives you an **Install / Manage Repos** link.
4. Click **Test Connection**, optionally pick a voice/language in **3. Review Style**, and configure checkout depth, harness/model, or Castframe rules in **4. Engine & Advanced**.

*(Prefer CLI? Run `bb pr-samurai setup-app --name my-pr-samurai` for the same manifest flow from a terminal.)*

### Option B — Manual setup (5 steps)

1. **Create the App:** open **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**. Name it (e.g. `pr-samurai` or `my-pr-samurai`), set any Homepage URL, and optionally upload [`assets/avatar.png`](assets/avatar.png) with **Badge background color** `#111315`.
2. **Disable Webhooks:** uncheck **Webhook → Active** (PR Samurai polls from bb locally).
3. **Grant minimal Repository permissions:**
   - **Pull requests:** `Read and write`
   - **Issues:** `Read and write`
   - **Contents:** `Read-only`
   - Leave all other permissions set to `No access`.
4. **Generate a Private Key:** copy the numeric **App ID**, click **Generate a private key**, and save the `.pem` file outside any git repo (for example `~/.config/bb-plugin-pr-samurai/app.pem`).
5. **Install the App:** click **Install App** and install it on your user account or organization (all repositories or selected repositories).

Configure and enable polling in **bb → Settings → Installed plugins → PR Samurai** (paste App ID + `.pem` path under **1. Connect GitHub → Manual GitHub App credentials**) or via CLI:

```bash
bb pr-samurai config --set authMode=github-app
bb pr-samurai config --set repositories=your-github-username
bb pr-samurai config --set allowedAuthors=your-github-username
bb pr-samurai test-auth
bb pr-samurai poll --dry-run
bb pr-samurai config --set pollingEnabled=true
```

---

## Persona Presets, Triggers & Language

| Setting | Options / Default | Behavior |
|---|---|---|
| `personaPreset` | **`shogun-samurai`** *(default)*, `calm-sensei`, `neutral-engineer`, `custom` | `shogun-samurai` addresses the requester by `@handle` and opens with a brief, dignified Bushido assessment of the PR; `calm-sensei` uses a restrained mentor voice; `neutral-engineer` uses plain staff-engineer prose with zero samurai imagery. |
| `customPersonaPrompt` | `""` (max 4096 chars) | Appended to the active preset, or replaces the preset voice when `personaPreset=custom`. |
| `triggerPatterns` | `@pr-samurai` and `@bot` *(one per line)* | Supports case-insensitive `@handle` mention boundaries, plain substrings, or `/regex/flags`. |
| `reviewLanguage` | **`auto`** *(default)*, `en` | `auto` replies in the language of the triggering comment (or `--focus`, falling back to PR title/body for bare `@pr-samurai` mentions); `en` forces English. |
| `castframePath` | `""` | Optional Castframe rules source: pass a version/ref (e.g. `v0.58.0`, `main`, `owner/repo@v0.58.0`, or a GitHub URL) to fetch read-only from GitHub with caching, OR pass a local Castframe checkout path. Combines `code-review`, `engineering-review-axes`, and/or `document-review` with repo `AGENTS.md`/`CLAUDE.md` fetched from the trusted base branch. |

---

## Security, Permissions & Cost

| Boundary | What PR Samurai does |
|---|---|
| **Fail-closed polling** | Automatic polling is enabled by default, but refuses to run reviews while GitHub auth, `repositories`, or `allowedAuthors` are empty so external commenters on public repos cannot consume quota. |
| **Read-only inspection** | Defaults to `reviewContextMode=local-checkout`: clones a cached bare mirror with git hooks/fsmonitor/symlinks disabled (tokens passed strictly via process env, never written to `.git/config`) and mounts a single-use detached worktree at `headSha` removed in `finally`, so the reviewer can read full files, callers, helpers, and tests without executing PR scripts. Switch to `diff-only` for zero-disk API-only reviews. |
| **Untrusted-data framing** | All PR titles, bodies, comments, diffs, and repo guidance files are wrapped in per-prompt random nonce tags (`<untrusted-pr-*-<nonce>>`). |
| **Isolated bb threads** | Spawns hidden bb threads (`visibility: "hidden"`, `parentNotifications: "off"`), mounts isolated `local-checkout` worktrees under a standard bb project (or falls back to bb's Personal project in `diff-only` mode), and archives + stops every worker thread in `finally`. |
| **Credentials & local state** | Local `.pem` key file (`0600` permissions via 1-click setup or manual path); RS256 JWTs signed in-process via Node's built-in `node:crypto` with zero third-party JWT libraries. Plugin settings and per-PR idempotency state (`processedCommentIds`, `lastReviewedSha`, `lastSeenUpdatedAt`, in-flight lock) are stored in `bb.storage.kv`. |
| **Network & token budget** | Polls GitHub API on schedule (skips unchanged PRs with 0 extra requests; fetches diffs only after a trigger matches). Bounded by `maxConcurrency`, `reviewTimeoutSeconds`, and `maxDiffBytes`. |

### When not to use PR Samurai

- You need reviews that execute untrusted PR build or test suites — run those in an isolated CI runner (GitHub Actions) alongside PR Samurai's static read-only review.
- You need a multi-tenant cloud webhook service shared across an organization without a local bb host.

---

## CLI & Settings Reference

### CLI commands

| Command | Purpose |
|---|---|
| `bb pr-samurai config [--set key=value] [--json]` | Inspect or update plugin settings from the CLI (syncs immediately with the BB Settings UI). |
| `bb pr-samurai setup-app [--name <name>] [--org <org>] [--port <n>] [--status\|--stop] [--json]` | 1-click GitHub App setup via the official GitHub App Manifest Flow (auto-saves `.pem` + bb settings, webhooks disabled). |
| `bb pr-samurai test-auth [--json]` | Live-verify GitHub App JWT/installations or `gh` CLI auth without posting. |
| `bb pr-samurai status [--json]` | Inspect auth mode, polling readiness, fail-closed `allowedAuthors`, persona preset, active concurrency, and recent runs. |
| `bb pr-samurai poll [--dry-run] [--json]` | Run one immediate polling pass across configured owners/repos (still enforces `allowedAuthors`). |
| `bb pr-samurai review <PR_URL\|owner/repo#n> [--async] [--dry-run] [--focus "..."] [--language auto\|en\|ru] [--context local-checkout\|diff-only] [--json]` | Review a single pull request on demand. `--async` starts (or attaches to an in-flight) review and returns immediately (`--json`: `{ reviewId, status, threadId, pr, headSha, reused }`); cannot be combined with `--dry-run`. In-flight server reviews survive CLI client timeouts/disconnects. |

### Settings (4 grouped sections in BB Settings + `bb pr-samurai config --set <key>=<value>`)

| Section / Setting | Default | Notes |
|---|---|---|
| **1. Connect GitHub** (`authMode`) | `github-app` | Honest readiness checklist, segmented toggle (`GitHub App` / `gh CLI fallback`), 1-click GitHub App setup (auto-folds once connected), Install/Manage link, live **Test Connection**, and collapsible manual credentials & confirmed disconnect. |
| **2. Watch Repositories** (`repositories`, `allowedAuthors`, `pollingEnabled`, `pollIntervalMinutes`, `reviewOnOpen`, `triggerPatterns`) | `pollingEnabled=true`, `2 min`, `@pr-samurai` / `@bot` | Unified repo list (`owner`, `owner/repo`, `-owner/repo`), fail-closed allowed authors (auto-trimmed), background polling interval (`1`–`60` min), optional auto-review on open PRs, and collapsible trigger phrases. |
| **3. Review Style** (`personaPreset`, `reviewLanguage`, `customPersonaPrompt`) | `shogun-samurai`, `auto`, `""` | Segmented pickers for voice (`Shogun Samurai`, `Calm Sensei`, `Neutral Engineer`, `Custom`) and reply language (`Auto`, `English`), plus collapsible extra instructions. |
| **4. Engine & Advanced** (`reviewContextMode`, `castframePath`, Harness/Model/Reasoning) | `local-checkout`, BB default | Segmented control for code inspection depth (`Full repo checkout` vs `Diff only`), installed BB harness/model/reasoning dropdowns, collapsible Castframe version/path, and **Reset to defaults**. |

---

## Update, Uninstall & Troubleshooting

```bash
bb plugin reload pr-samurai   # reload after local edits
bb plugin remove pr-samurai   # uninstall (removes secrets/ and files/)
bb plugin logs pr-samurai -n 50
```

- **Polling reports `allowedAuthors is empty`:** configure at least one GitHub username (`bb pr-samurai config --set allowedAuthors=your-login` or in **2. Watch Repositories**).
- **Inline comments moved to summary:** PR Samurai strictly validates every line against GitHub diff hunks (and retries on HTTP `422`), relocating out-of-hunk comments into the review body so reviews never fail silently.

## Development

- Agent skill reference: [`skills/pr-samurai/SKILL.md`](skills/pr-samurai/SKILL.md).
- Local verification: `npm install && npm run typecheck && npm test && npm run build`.

## License

[MIT](LICENSE)
