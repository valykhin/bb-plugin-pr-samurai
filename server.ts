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
        summary: "Conversational, read-only GitHub PR reviewer with inline diff comments",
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
        },
      }),
    );
  };
}

function combineAbortSignals(a: AbortSignal, b?: AbortSignal): AbortSignal {
  if (!b) return a;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([a, b]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (a.aborted || b.aborted) {
    controller.abort();
  } else {
    a.addEventListener("abort", onAbort, { once: true });
    b.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}

export default createPlugin();
