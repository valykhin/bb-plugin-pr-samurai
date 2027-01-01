import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import {
  SETTINGS_DESCRIPTORS,
  resolveConfig,
  validateConfigForPolling,
  type ResolvedConfig,
} from "./src/config.ts";
import {
  createGitHubClient,
  parsePullRequestRef,
  type GitHubClient,
} from "./src/github-client.ts";
import { GitHubAppSetupManager } from "./src/github-app-setup.ts";
import { PLUGIN_IDENTITY } from "./src/identity.ts";
import { ReviewRunner } from "./src/reviewer-runner.ts";
import { ReviewStateStore } from "./src/state-store.ts";

export interface PluginRuntimeOverrides {
  createClient?: (config: ResolvedConfig) => GitHubClient;
}

export function createPlugin(overrides?: PluginRuntimeOverrides) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settings = bb.settings.define(SETTINGS_DESCRIPTORS);
    const store = new ReviewStateStore(bb.storage.kv);
    const runner = new ReviewRunner(bb, store);
    const setupManager = new GitHubAppSetupManager();
    const disposeController = new AbortController();

    let cachedClientKey = "";
    let cachedClient: GitHubClient | null = null;
    let pollInProgress = false;

    function clientFingerprint(config: ResolvedConfig): string {
      const keyHash = config.privateKeyPem
        ? createHash("sha256").update(config.privateKeyPem).digest("hex")
        : "";
      return JSON.stringify([
        config.authMode,
        config.appId,
        config.installationId,
        config.privateKeyPath,
        keyHash,
        config.botLogin,
      ]);
    }

    function getGitHubClient(config: ResolvedConfig): GitHubClient {
      const key = clientFingerprint(config);
      if (cachedClient && cachedClientKey === key) {
        return cachedClient;
      }
      const factory = overrides?.createClient ?? createGitHubClient;
      cachedClient = factory(config);
      cachedClientKey = key;
      return cachedClient;
    }

    async function readConfig(): Promise<ResolvedConfig> {
      return resolveConfig(await settings.get());
    }

    function checkNeedsConfiguration(config: ResolvedConfig): void {
      if (!config.pollingEnabled) return;
      const issues = validateConfigForPolling(config);
      if (issues.length > 0) {
        bb.status.needsConfiguration(issues.join("; "));
      }
    }

    const initialConfig = await readConfig();
    checkNeedsConfiguration(initialConfig);

    settings.onChange((nextRaw) => {
      cachedClient = null;
      cachedClientKey = "";
      checkNeedsConfiguration(resolveConfig(nextRaw));
    });

    bb.events.on("experimental_thread.settled", (event) => {
      const threadId = event.thread.id;
      switch (event.outcome) {
        case "completed":
          runner.notifyThreadSettled(threadId, {
            outcome: "completed",
            lastAssistantText: event.lastAssistantText,
          });
          break;
        case "failed":
          runner.notifyThreadSettled(threadId, {
            outcome: "failed",
            error: event.error,
          });
          break;
        case "archived":
          runner.notifyThreadSettled(threadId, { outcome: "archived" });
          break;
        case "deleted":
          runner.notifyThreadSettled(threadId, { outcome: "deleted" });
          break;
        case "cancelled":
          if (event.entry.originPluginId === bb.pluginId) {
            runner.notifyThreadSettled(threadId, { outcome: "cancelled" });
          }
          break;
      }
    });

    bb.onDispose(() => {
      disposeController.abort();
      void setupManager.stop();
      cachedClient = null;
      cachedClientKey = "";
    });

    bb.background.schedule("poll-prs", "*/1 * * * *", async () => {
      if (disposeController.signal.aborted || pollInProgress) return;
      const config = await readConfig();
      if (!config.pollingEnabled) return;

      const meta = await store.getMeta();
      if (meta.lastPollAt) {
        const elapsedMs = Date.now() - Date.parse(meta.lastPollAt);
        const intervalMs = config.pollIntervalMinutes * 60_000;
        if (Number.isFinite(elapsedMs) && elapsedMs < intervalMs - 5_000) {
          return;
        }
      }

      const issues = validateConfigForPolling(config);
      if (issues.length > 0) {
        bb.log.warn(`Scheduled poll skipped: ${issues.join("; ")}`);
        await store.recordPollSummary({
          at: new Date().toISOString(),
          reposScanned: 0,
          prsChecked: 0,
          reviewsTriggered: 0,
          skippedReason: issues.join("; "),
          errors: [],
        });
        return;
      }

      pollInProgress = true;
      try {
        const github = getGitHubClient(config);
        const summary = await runner.pollOnce({
          config,
          github,
          dryRun: false,
          signal: disposeController.signal,
        });
        if (summary.reviewsTriggered > 0 || summary.errors.length > 0) {
          bb.log.info(
            `Poll finished: repos=${summary.reposScanned}, prs=${summary.prsChecked}, triggered=${summary.reviewsTriggered}, errors=${summary.errors.length}`,
          );
        }
      } finally {
        pollInProgress = false;
      }
    });

    bb.cli.register(
      defineCli({
        name: PLUGIN_IDENTITY.cliName,
        summary: "PR Samurai — Bushido-guided, conversational, read-only GitHub PR reviewer",
        commands: {
          review: cliCommand({
            summary: "Review a GitHub PR by URL or owner/repo#number",
            positionals: [
              {
                name: "pr",
                description: "GitHub PR URL (https://github.com/owner/repo/pull/123) or owner/repo#123",
                required: true,
              },
            ],
            options: {
              "dry-run": {
                type: "boolean",
                description: "Run the reviewer thread and print the formatted review without posting to GitHub",
              },
              focus: {
                type: "string",
                description: "Optional focus note or question passed to the reviewer",
              },
              language: {
                type: "enum",
                values: ["auto", "en", "ru"],
                default: "auto",
                description: "Override review language for this run",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON",
              },
            },
            run: async (input, ctx) => {
              let ref;
              try {
                ref = parsePullRequestRef(input.positionals.pr);
              } catch (err) {
                throw new PluginCliError(err instanceof Error ? err.message : String(err), {
                  code: "invalid_pr_ref",
                  hint: "Pass a full GitHub PR URL or owner/repo#number.",
                });
              }

              const config = await readConfig();
              let github: GitHubClient;
              try {
                github = getGitHubClient(config);
              } catch (err) {
                throw new PluginCliError(err instanceof Error ? err.message : String(err), {
                  code: "auth_not_configured",
                  hint: `Run \`bb ${PLUGIN_IDENTITY.cliName} test-auth\` after configuring GitHub App settings or switching authMode to gh-cli.`,
                });
              }

              const signal = combineAbortSignals(disposeController.signal, ctx.signal);
              const languageOverride =
                input.options.language === "en" || input.options.language === "ru"
                  ? input.options.language
                  : undefined;

              const result = await runner.reviewPullRequest({
                owner: ref.owner,
                repo: ref.repo,
                pullNumber: ref.number,
                config,
                github,
                dryRun: Boolean(input.options["dry-run"]),
                isManualCli: true,
                focusNote: input.options.focus,
                languageOverride,
                signal,
              });

              if (input.options.json) {
                return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + "\n" };
              }

              const lines = [
                `${result.dryRun ? "[dry-run] " : ""}Reviewed ${result.repo}#${result.prNumber} @ ${result.headSha}`,
                `Verdict: ${result.verdict} (GitHub event: ${result.event})`,
                `Inline comments: ${result.inlinePosted} posted${
                  result.inlineMovedToBody > 0 ? `, ${result.inlineMovedToBody} moved to summary` : ""
                }`,
                `Reviewer thread: ${result.threadId}`,
              ];
              if (result.reviewUrl) lines.push(`Review URL: ${result.reviewUrl}`);
              if (result.dryRun && result.bodyPreview) {
                lines.push("", "--- Review body preview ---", result.bodyPreview);
              }
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            },
          }),
          poll: cliCommand({
            summary: "Run one immediate polling pass across configured owners/repositories",
            options: {
              "dry-run": {
                type: "boolean",
                description: "Scan repositories and report triggers without spawning reviews or posting to GitHub",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON",
              },
            },
            run: async (input, ctx) => {
              const config = await readConfig();
              const issues = validateConfigForPolling(config);
              if (issues.length > 0) {
                throw new PluginCliError(`Polling configuration incomplete: ${issues.join("; ")}`, {
                  code: "polling_not_configured",
                  hint: "Configure owners/includeRepos, allowedAuthors (fail-closed), and GitHub credentials in plugin settings.",
                });
              }

              let github: GitHubClient;
              try {
                github = getGitHubClient(config);
              } catch (err) {
                throw new PluginCliError(err instanceof Error ? err.message : String(err), {
                  code: "auth_not_configured",
                });
              }

              const signal = combineAbortSignals(disposeController.signal, ctx.signal);
              const summary = await runner.pollOnce({
                config,
                github,
                dryRun: Boolean(input.options["dry-run"]),
                signal,
              });

              if (input.options.json) {
                return { exitCode: 0, stdout: JSON.stringify(summary, null, 2) + "\n" };
              }

              const lines = [
                `Poll complete (${summary.at})`,
                `Repos scanned: ${summary.reposScanned}`,
                `Open PRs checked: ${summary.prsChecked}`,
                `Reviews triggered: ${summary.reviewsTriggered}${input.options["dry-run"] ? " (dry-run)" : ""}`,
              ];
              if (summary.skippedReason) lines.push(`Skipped: ${summary.skippedReason}`);
              if (summary.errors.length > 0) {
                lines.push("Errors:", ...summary.errors.map((e) => `  - ${e}`));
              }
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            },
          }),
          status: cliCommand({
            summary: "Show plugin configuration readiness, active reviews, last poll, and recent runs",
            options: {
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON",
              },
            },
            run: async (input) => {
              const config = await readConfig();
              const meta = await store.getMeta();
              const issues = validateConfigForPolling(config);

              const payload = {
                pluginId: bb.pluginId,
                authMode: config.authMode,
                pollingEnabled: config.pollingEnabled,
                pollIntervalMinutes: config.pollIntervalMinutes,
                owners: config.owners,
                includeRepos: config.includeRepos,
                ignoreRepos: config.ignoreRepos,
                allowedAuthorsCount: config.allowedAuthors.length,
                failClosedSafe: config.allowedAuthors.length > 0,
                reviewOnOpen: config.reviewOnOpen,
                personaPreset: config.personaPreset,
                reviewLanguage: config.reviewLanguage,
                castframeConfigured: Boolean(config.castframePath),
                maxConcurrency: config.maxConcurrency,
                activeReviews: runner.activeReviews,
                pollingIssues: issues,
                lastPollAt: meta.lastPollAt,
                lastPollSummary: meta.lastPollSummary,
                recentRuns: meta.recentRuns.slice(0, 10),
              };

              if (input.options.json) {
                return { exitCode: 0, stdout: JSON.stringify(payload, null, 2) + "\n" };
              }

              const lines = [
                `${PLUGIN_IDENTITY.displayName} (${bb.pluginId})`,
                `Auth mode: ${config.authMode}`,
                `Polling: ${config.pollingEnabled ? `enabled (every ${config.pollIntervalMinutes}m)` : "disabled"}`,
                `Owners: ${config.owners.length > 0 ? config.owners.join(", ") : "(none)"}`,
                `Allowed authors: ${config.allowedAuthors.length > 0 ? config.allowedAuthors.join(", ") : "(empty — fail-closed)"}`,
                `Persona preset: ${config.personaPreset} (language: ${config.reviewLanguage})`,
                `Active reviews: ${runner.activeReviews}/${config.maxConcurrency}`,
                `Last poll: ${meta.lastPollAt ?? "never"}`,
              ];
              if (issues.length > 0) {
                lines.push(`Polling readiness issues: ${issues.join("; ")}`);
              }
              if (meta.recentRuns.length > 0) {
                lines.push("", "Recent runs:");
                for (const run of meta.recentRuns.slice(0, 10)) {
                  lines.push(
                    `  - ${run.repo}#${run.prNumber} @ ${run.headSha.slice(0, 7) || "unknown"} | ${run.status}${
                      run.verdict ? ` (${run.verdict}, ${run.inlineCount} inline)` : ""
                    }${run.error ? ` | error: ${run.error}` : ""}`,
                  );
                }
              }
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            },
          }),
          "test-auth": cliCommand({
            summary: "Verify GitHub App JWT/installations or gh CLI authentication without posting",
            options: {
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON",
              },
            },
            run: async (input, ctx) => {
              const config = await readConfig();
              let github: GitHubClient;
              try {
                github = getGitHubClient(config);
              } catch (err) {
                throw new PluginCliError(err instanceof Error ? err.message : String(err), {
                  code: "auth_not_configured",
                  hint: "Configure appId + privateKeyPath/privateKeyPem, or set authMode=gh-cli.",
                });
              }

              const signal = combineAbortSignals(disposeController.signal, ctx.signal);
              const result = await github.testAuth(signal);
              if (input.options.json) {
                return { exitCode: result.ok ? 0 : 1, stdout: JSON.stringify(result, null, 2) + "\n" };
              }
              const lines = [
                `Auth mode: ${result.mode}`,
                `Status: ${result.ok ? "OK" : "FAILED"}`,
                `Identity: ${result.login ?? "(unknown)"}`,
                `Detail: ${result.detail}`,
              ];
              if (result.installations && result.installations.length > 0) {
                lines.push(
                  "Installations:",
                  ...result.installations.map(
                    (i) => `  - #${i.id}: ${i.account} (${i.targetType})`,
                  ),
                );
              }
              return { exitCode: result.ok ? 0 : 1, stdout: lines.join("\n") + "\n" };
            },
          }),
          "setup-app": cliCommand({
            summary: "1-click GitHub App setup via the official GitHub App Manifest Flow (no webhooks)",
            options: {
              name: {
                type: "string",
                description: "Desired GitHub App name (default: pr-samurai)",
              },
              org: {
                type: "string",
                description: "Create the App under a GitHub organization instead of your personal account",
              },
              port: {
                type: "integer",
                min: 0,
                max: 65535,
                description: "Loopback TCP port to listen on (0 = auto-pick free port)",
              },
              "public-url": {
                type: "string",
                description: "Explicit public origin (e.g. from `bb connect expose <port>`) for redirect_url",
              },
              "key-path": {
                type: "string",
                description: "Destination path for the downloaded .pem file (default: ~/.bb/secrets/<slug>.pem)",
              },
              timeout: {
                type: "integer",
                min: 30,
                max: 900,
                description: "Auto-shutdown timeout in seconds (default: 600)",
              },
              "no-save": {
                type: "boolean",
                description: "Save the .pem file without modifying bb plugin settings",
              },
              status: {
                type: "boolean",
                description: "Show status of the current or most recent setup-app session",
              },
              stop: {
                type: "boolean",
                description: "Stop any running setup-app callback server",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON",
              },
            },
            run: async (input) => {
              if (input.options.stop) {
                await setupManager.stop();
                const payload = { ok: true, status: setupManager.getStatus().status };
                return {
                  exitCode: 0,
                  stdout: input.options.json
                    ? JSON.stringify(payload, null, 2) + "\n"
                    : "GitHub App setup server stopped.\n",
                };
              }

              if (input.options.status) {
                const state = setupManager.getStatus();
                if (input.options.json) {
                  return { exitCode: 0, stdout: JSON.stringify(state, null, 2) + "\n" };
                }
                if (state.status === "idle") {
                  return { exitCode: 0, stdout: "Setup status: idle (no active setup session).\n" };
                }
                if (state.status === "waiting") {
                  return {
                    exitCode: 0,
                    stdout: [
                      `Setup status: waiting for GitHub callback`,
                      `Local URL: ${state.localUrl}`,
                      ...(state.publicUrl ? [`Public URL: ${state.publicUrl}`] : []),
                      `Port: ${state.port}`,
                      `App name: ${state.appName}${state.org ? ` (org: ${state.org})` : ""}`,
                      `Expires at: ${state.expiresAt}`,
                    ].join("\n") + "\n",
                  };
                }
                if (state.status === "completed") {
                  const r = state.result;
                  return {
                    exitCode: 0,
                    stdout: [
                      `Setup status: completed`,
                      `App: @${r.slug}[bot] (App ID: ${r.appId})`,
                      `Private key saved: ${r.privateKeyPath}`,
                      `BB settings saved: ${r.settingsSaved ? "yes" : "no"}`,
                      `Install App URL: ${r.installUrl}`,
                      `App settings URL: ${r.htmlUrl}`,
                    ].join("\n") + "\n",
                  };
                }
                return {
                  exitCode: 1,
                  stdout: `Setup status: failed\nError: ${state.error}\n`,
                };
              }

              try {
                const started = await setupManager.start({
                  appName: input.options.name,
                  org: input.options.org,
                  port: input.options.port,
                  publicUrl: input.options["public-url"],
                  keyPath: input.options["key-path"],
                  timeoutSeconds: input.options.timeout,
                  saveSettings: !input.options["no-save"],
                  onCompleted: async (result) => {
                    const current = await readConfig();
                    const patch: Record<string, string | null> = {
                      authMode: "github-app",
                      appId: result.appId,
                      privateKeyPath: result.privateKeyPath,
                      privateKeyPem: null,
                      botLogin: result.slug,
                    };
                    if (result.ownerLogin) {
                      if (current.owners.length === 0) patch.owners = result.ownerLogin;
                      if (current.allowedAuthors.length === 0) {
                        patch.allowedAuthors = result.ownerLogin;
                      }
                    }
                    await settings.experimental_set(patch);
                    cachedClient = null;
                    cachedClientKey = "";
                  },
                });

                if (input.options.json) {
                  return { exitCode: 0, stdout: JSON.stringify(started, null, 2) + "\n" };
                }

                const lines = [
                  `GitHub App 1-click setup server started on 127.0.0.1:${started.port}`,
                  `Open in browser: ${started.publicUrl ?? started.localUrl}`,
                  `App name: ${started.appName}${started.org ? ` (org: ${started.org})` : ""}`,
                  `Expires at: ${started.expiresAt}`,
                  "",
                  `Using bb remotely? Run \`bb connect expose ${started.port}\` and open the shared HTTPS URL instead.`,
                  `Check progress anytime with \`bb ${PLUGIN_IDENTITY.cliName} setup-app --status\`.`,
                ];
                return { exitCode: 0, stdout: lines.join("\n") + "\n" };
              } catch (err) {
                throw new PluginCliError(err instanceof Error ? err.message : String(err), {
                  code: "setup_app_failed",
                });
              }
            },
          }),
        },
      }),
    );
  };
}

function combineAbortSignals(a: AbortSignal, b?: AbortSignal): AbortSignal {
  return b ? AbortSignal.any([a, b]) : a;
}

export default createPlugin();
