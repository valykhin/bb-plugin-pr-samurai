import {
  PluginCliError,
  cliCommand,
  defineCli,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import { rpcContract, STATE_CHANNEL, type SettingsPanelState } from "./contract.ts";
import {
  GITHUB_APP_KV_KEY,
  MODEL_CONFIG_KV_KEY,
  SETTINGS_KV_KEY,
  mergePluginSettings,
  resolveConfig,
  validateConfigForPolling,
  type RawPluginSettings,
  type ResolvedConfig,
  type StoredGitHubAppConfig,
  type StoredModelConfig,
} from "./src/config.ts";
import {
  BrowserManifestSetupStore,
  GitHubAppSetupManager,
  exchangeManifestCode,
  renderErrorPageHtml,
  renderSuccessPageHtml,
  savePrivateKeyFile,
  type SetupCompletedResult,
} from "./src/github-app-setup.ts";
import {
  createGitHubClient,
  parsePullRequestRef,
  type GitHubClient,
} from "./src/github-client.ts";
import { PLUGIN_IDENTITY } from "./src/identity.ts";
import type { PrepareCheckoutOptions, PreparedPrCheckout } from "./src/repo-checkout.ts";
import { ReviewRunner } from "./src/reviewer-runner.ts";
import { ReviewStateStore } from "./src/state-store.ts";

export interface PluginRuntimeOverrides {
  createClient?: (config: ResolvedConfig) => GitHubClient;
  prepareCheckout?: (opts: PrepareCheckoutOptions) => Promise<PreparedPrCheckout>;
}

export function createPlugin(overrides?: PluginRuntimeOverrides) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const store = new ReviewStateStore(bb.storage.kv);
    const runner = new ReviewRunner(bb, store, overrides?.prepareCheckout);
    const setupManager = new GitHubAppSetupManager();
    const browserSetupStore = new BrowserManifestSetupStore();
    const disposeController = new AbortController();

    let cachedClientKey = "";
    let cachedClient: GitHubClient | null = null;
    let pollInProgress = false;
    let lastSkipWarnReason = "";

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

    function invalidateClient(): void {
      cachedClient = null;
      cachedClientKey = "";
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

    async function readRawSettings(): Promise<RawPluginSettings> {
      const stored = await bb.storage.kv.get<Partial<RawPluginSettings>>(SETTINGS_KV_KEY);
      return mergePluginSettings(stored);
    }

    async function writeSettingsPatch(
      patch: Partial<RawPluginSettings>,
    ): Promise<RawPluginSettings> {
      const current = await readRawSettings();
      const next = mergePluginSettings({ ...current, ...patch });
      await bb.storage.kv.set(SETTINGS_KV_KEY, next);
      invalidateClient();
      bb.realtime.publish(STATE_CHANNEL, { reason: "settings-changed" });
      return next;
    }

    async function readStoredGitHubApp(): Promise<StoredGitHubAppConfig | null> {
      const stored = await bb.storage.kv.get<StoredGitHubAppConfig>(GITHUB_APP_KV_KEY);
      return stored && typeof stored === "object" ? stored : null;
    }

    async function readStoredModelConfig(): Promise<StoredModelConfig | null> {
      const stored = await bb.storage.kv.get<StoredModelConfig>(MODEL_CONFIG_KV_KEY);
      return stored && typeof stored === "object" ? stored : null;
    }

    async function readConfig(): Promise<ResolvedConfig> {
      const [raw, githubApp, modelConfig] = await Promise.all([
        readRawSettings(),
        readStoredGitHubApp(),
        readStoredModelConfig(),
      ]);
      return resolveConfig(raw, { githubApp, modelConfig });
    }

    async function buildPanelState(): Promise<SettingsPanelState> {
      const [raw, githubApp, modelConfig] = await Promise.all([
        readRawSettings(),
        readStoredGitHubApp(),
        readStoredModelConfig(),
      ]);
      const config = resolveConfig(raw, { githubApp, modelConfig });
      const appId = (githubApp?.appId ?? "").trim();
      const privateKeyPath = (githubApp?.privateKeyPath ?? "").trim();
      const slug = (githubApp?.slug ?? "").trim();
      const installUrl =
        (githubApp?.installUrl ?? "").trim() ||
        (slug ? `https://github.com/apps/${encodeURIComponent(slug)}/installations/new` : "");

      return {
        pluginId: bb.pluginId,
        authMode: config.authMode,
        settings: raw,
        githubApp: {
          connected: Boolean(appId && privateKeyPath),
          appId,
          privateKeyPath,
          slug,
          installUrl,
        },
        modelConfig: {
          providerId: config.providerId,
          model: config.model,
          reasoningLevel: config.reasoningLevel,
        },
        pollingEnabled: config.pollingEnabled,
        pollingIssues: validateConfigForPolling(config),
        activeReviews: runner.activeReviews,
      };
    }

    async function persistCompletedAppSetup(result: SetupCompletedResult): Promise<void> {
      const storedApp: StoredGitHubAppConfig = {
        appId: result.appId,
        privateKeyPath: result.privateKeyPath,
        slug: result.slug,
        installUrl: result.installUrl,
      };
      await bb.storage.kv.set(GITHUB_APP_KV_KEY, storedApp);

      const current = await readConfig();
      const patch: Partial<RawPluginSettings> = {
        authMode: "github-app",
      };
      if (result.ownerLogin) {
        if (current.owners.length === 0 && current.includeRepos.length === 0) {
          patch.repositories = result.ownerLogin;
        }
        if (current.allowedAuthors.length === 0) {
          patch.allowedAuthors = result.ownerLogin;
        }
      }
      await writeSettingsPatch(patch);
      bb.realtime.publish(STATE_CHANNEL, { reason: "github-app-connected" });
    }

    // Native 1-click GitHub App Manifest Flow callback route (no extra port or tunnel needed!).
    bb.http.route(
      "GET",
      "/github-app/callback",
      async (c) => {
        const reqUrl = new URL(c.req.url);
        const state = reqUrl.searchParams.get("state") ?? "";
        const code = reqUrl.searchParams.get("code") ?? "";

        if (!browserSetupStore.consume(state)) {
          return new Response(
            renderErrorPageHtml(
              "Invalid, expired, or already-used setup state. Return to BB Settings → PR Samurai and click Connect GitHub App again.",
            ),
            {
              status: 400,
              headers: {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              },
            },
          );
        }

        if (!code.trim()) {
          return new Response(
            renderErrorPageHtml("GitHub did not return a manifest conversion code."),
            {
              status: 400,
              headers: {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              },
            },
          );
        }

        try {
          const converted = await exchangeManifestCode(code);
          const privateKeyPath = savePrivateKeyFile(converted.slug, converted.pem);
          const result: SetupCompletedResult = {
            appId: String(converted.id),
            slug: converted.slug,
            name: converted.name,
            htmlUrl: converted.htmlUrl,
            installUrl: converted.installUrl,
            ownerLogin: converted.ownerLogin,
            privateKeyPath,
            settingsSaved: true,
            completedAt: new Date().toISOString(),
          };
          await persistCompletedAppSetup(result);
          return new Response(renderSuccessPageHtml(result), {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          bb.log.error(`GitHub App manifest callback failed: ${message}`);
          return new Response(renderErrorPageHtml(message), {
            status: 500,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          });
        }
      },
      { auth: "none" },
    );

    bb.rpc.register(rpcContract, {
      getSettingsPanelState: async () => buildPanelState(),

      saveSettings: async (patch) => {
        await writeSettingsPatch(patch);
        return buildPanelState();
      },

      prepareAppSetup: async ({ appName, org, origin }) => {
        let parsedOrigin: URL;
        try {
          parsedOrigin = new URL(origin);
        } catch {
          throw new experimental_PluginRpcRefusal({
            code: "invalid",
            message: "Invalid origin URL.",
          });
        }
        if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
          throw new experimental_PluginRpcRefusal({
            code: "invalid",
            message: "Origin must use http or https.",
          });
        }

        const redirectUrl = `${parsedOrigin.origin}/api/v1/plugins/${encodeURIComponent(bb.pluginId)}/http/github-app/callback`;
        const prepared = browserSetupStore.prepare({
          appName: appName?.trim() || undefined,
          org: org?.trim() || undefined,
          redirectUrl,
        });
        return {
          actionUrl: prepared.actionUrl,
          manifestJson: prepared.manifestJson,
          redirectUrl: prepared.redirectUrl,
        };
      },

      saveManualApp: async ({ appId, privateKeyPath, disconnect }) => {
        if (disconnect) {
          await bb.storage.kv.delete(GITHUB_APP_KV_KEY);
          invalidateClient();
          bb.realtime.publish(STATE_CHANNEL, { reason: "github-app-disconnected" });
          return buildPanelState();
        }

        const cleanId = (appId ?? "").trim();
        const cleanPath = (privateKeyPath ?? "").trim();
        if (!cleanId || !cleanPath) {
          throw new experimental_PluginRpcRefusal({
            code: "invalid",
            message: "Both App ID and private key (.pem) path are required.",
          });
        }

        const existing = await readStoredGitHubApp();
        await bb.storage.kv.set(GITHUB_APP_KV_KEY, {
          appId: cleanId,
          privateKeyPath: cleanPath,
          slug: existing?.appId === cleanId ? existing.slug : "",
          installUrl: existing?.appId === cleanId ? existing.installUrl : "",
        } satisfies StoredGitHubAppConfig);
        await writeSettingsPatch({ authMode: "github-app" });
        bb.realtime.publish(STATE_CHANNEL, { reason: "github-app-updated" });
        return buildPanelState();
      },

      testAuth: async (_input, ctx) => {
        const config = await readConfig();
        let github: GitHubClient;
        try {
          github = getGitHubClient(config);
        } catch (err) {
          return {
            ok: false,
            mode: config.authMode,
            login: null,
            detail: err instanceof Error ? err.message : String(err),
            installations: [],
          };
        }
        try {
          const result = await github.testAuth(
            combineAbortSignals(disposeController.signal, ctx.experimental_signal),
          );
          if (result.ok && result.mode === "github-app" && result.botSlug) {
            const existing = await readStoredGitHubApp();
            if (existing && existing.slug !== result.botSlug) {
              await bb.storage.kv.set(GITHUB_APP_KV_KEY, {
                ...existing,
                slug: result.botSlug,
                installUrl:
                  existing.installUrl ||
                  `https://github.com/apps/${encodeURIComponent(result.botSlug)}/installations/new`,
              } satisfies StoredGitHubAppConfig);
              bb.realtime.publish(STATE_CHANNEL, { reason: "github-app-verified" });
            }
          }
          return {
            ok: result.ok,
            mode: result.mode,
            login: result.login ?? null,
            detail: result.detail,
            installations: result.installations ?? [],
          };
        } catch (err) {
          return {
            ok: false,
            mode: config.authMode,
            login: null,
            detail: err instanceof Error ? err.message : String(err),
            installations: [],
          };
        }
      },

      listProviderModels: async ({ providerId }, ctx) => {
        try {
          const res = await bb.sdk.providers.models({
            providerId,
            preferCached: true,
            signal: combineAbortSignals(disposeController.signal, ctx.experimental_signal),
          });
          return {
            models: res.models.map((m) => ({
              id: m.model || m.id,
              displayName: m.displayName || m.model || m.id,
              isDefault: Boolean(m.isDefault),
              defaultReasoningEffort: m.defaultReasoningEffort || "",
            })),
            error: res.modelLoadError?.detail ?? res.modelLoadError?.code ?? null,
          };
        } catch (err) {
          return {
            models: [],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },

      saveModelConfig: async ({ providerId, model, reasoningLevel }) => {
        const next: StoredModelConfig = {
          providerId: providerId?.trim() || null,
          model: model?.trim() || null,
          reasoningLevel: reasoningLevel?.trim() || null,
        };
        await bb.storage.kv.set(MODEL_CONFIG_KV_KEY, next);
        bb.realtime.publish(STATE_CHANNEL, { reason: "model-config-updated" });
        return buildPanelState();
      },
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

    bb.onDispose(async () => {
      disposeController.abort();
      browserSetupStore.clear();
      invalidateClient();
      await Promise.allSettled([setupManager.stop(), runner.drainActiveReviews(5_000)]);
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
        const reason = issues.join("; ");
        if (reason !== lastSkipWarnReason) {
          bb.log.warn(`Scheduled poll paused (fail-closed): ${reason}`);
          lastSkipWarnReason = reason;
        }
        await store.recordPollSummary({
          at: new Date().toISOString(),
          reposScanned: 0,
          prsChecked: 0,
          reviewsTriggered: 0,
          skippedReason: reason,
          errors: [],
        });
        return;
      }
      lastSkipWarnReason = "";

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
              async: {
                type: "boolean",
                description:
                  "Start (or attach to an in-flight) review on the bb server and return immediately with reviewId and status",
              },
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
              context: {
                type: "enum",
                values: ["local-checkout", "diff-only"],
                description: "Override review context mode (local-checkout or diff-only) for this run",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON",
              },
            },
            run: async (input, ctx) => {
              if (ctx.signal?.aborted) {
                throw new PluginCliError("Review command aborted before starting.", {
                  code: "aborted",
                });
              }

              let ref;
              try {
                ref = parsePullRequestRef(input.positionals.pr);
              } catch (err) {
                throw new PluginCliError(err instanceof Error ? err.message : String(err), {
                  code: "invalid_pr_ref",
                  hint: "Pass a full GitHub PR URL or owner/repo#number.",
                });
              }

              if (input.options.async && input.options["dry-run"]) {
                throw new PluginCliError("Cannot combine --async with --dry-run.", {
                  code: "invalid_options",
                  hint: "Omit --async to print the dry-run review preview, or omit --dry-run to run asynchronously and post to GitHub.",
                });
              }

              const config = await readConfig();
              let github: GitHubClient;
              try {
                github = getGitHubClient(config);
              } catch (err) {
                throw new PluginCliError(err instanceof Error ? err.message : String(err), {
                  code: "auth_not_configured",
                  hint: `Connect a GitHub App in BB Settings → PR Samurai (or run \`bb ${PLUGIN_IDENTITY.cliName} setup-app\`) or switch authMode to gh-cli.`,
                });
              }

              if (ctx.signal?.aborted) {
                throw new PluginCliError("Review command aborted before starting.", {
                  code: "aborted",
                });
              }

              const languageOverride =
                input.options.language === "en" || input.options.language === "ru"
                  ? input.options.language
                  : undefined;
              const contextModeOverride =
                input.options.context === "local-checkout" || input.options.context === "diff-only"
                  ? input.options.context
                  : undefined;

              const dryRun = Boolean(input.options["dry-run"]);
              // Dry-runs print preview only to the calling CLI and never post to GitHub, so they
              // cancel with the caller instead of burning tokens detached. Real reviews bind strictly
              // to plugin disposal so caller timeouts/disconnects never kill an in-flight review.
              const reviewOptions = {
                owner: ref.owner,
                repo: ref.repo,
                pullNumber: ref.number,
                config,
                github,
                dryRun,
                isManualCli: true,
                reuseInFlight: !dryRun,
                focusNote: input.options.focus,
                languageOverride,
                contextModeOverride,
                signal: dryRun
                  ? combineAbortSignals(disposeController.signal, ctx.signal)
                  : disposeController.signal,
              };

              if (input.options.async) {
                const handlePromise = runner.startReviewAsync(reviewOptions);
                handlePromise.catch(() => {});
                const handle = await raceWithCallerSignal(handlePromise, ctx.signal);

                if (input.options.json) {
                  return { exitCode: 0, stdout: JSON.stringify(handle, null, 2) + "\n" };
                }

                const lines = [
                  `${handle.reused ? "Attached to in-flight review" : "Review started (async)"}: ${handle.reviewId} (status: ${handle.status})`,
                  `PR: ${handle.pr} @ ${handle.headSha}`,
                  `Reviewer thread: ${handle.threadId ?? `pending (check \`bb ${PLUGIN_IDENTITY.cliName} status\`)`}`,
                ];
                return { exitCode: 0, stdout: lines.join("\n") + "\n" };
              }

              if (dryRun) {
                const result = await runner.reviewPullRequest(reviewOptions);
                if (input.options.json) {
                  return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + "\n" };
                }
                const lines = [
                  `[dry-run] Reviewed ${result.repo}#${result.prNumber} @ ${result.headSha}`,
                  `Review ID: ${result.reviewId}`,
                  `Verdict: ${result.verdict} (GitHub event: ${result.event})`,
                  `Inline comments: ${result.inlinePosted} posted${
                    result.inlineMovedToBody > 0 ? `, ${result.inlineMovedToBody} moved to summary` : ""
                  }`,
                  `Reviewer thread: ${result.threadId}`,
                ];
                if (result.bodyPreview) {
                  lines.push("", "--- Review body preview ---", result.bodyPreview);
                }
                return { exitCode: 0, stdout: lines.join("\n") + "\n" };
              }

              const reviewPromise = runner.reviewPullRequest(reviewOptions);
              // Prevent unhandled rejections if the caller disconnects while the server review keeps running.
              reviewPromise.catch(() => {});
              const result = await raceWithCallerSignal(reviewPromise, ctx.signal);

              if (input.options.json) {
                return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + "\n" };
              }

              const lines = [
                `${result.dryRun ? "[dry-run] " : ""}Reviewed ${result.repo}#${result.prNumber} @ ${result.headSha}`,
                `Review ID: ${result.reviewId}`,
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
            summary: "Run one immediate polling pass across configured repositories",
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
                  hint: "Configure repositories, allowedAuthors (fail-closed), and GitHub credentials in BB Settings → PR Samurai.",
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

              const scanSignal = combineAbortSignals(disposeController.signal, ctx.signal);
              const pollPromise = runner.pollOnce({
                config,
                github,
                dryRun: Boolean(input.options["dry-run"]),
                signal: scanSignal,
                // Keep triggered reviews detached from CLI poll disconnects so shared runs finish cleanly.
                reviewSignal: disposeController.signal,
              });
              pollPromise.catch(() => {});
              const summary = await raceWithCallerSignal(pollPromise, ctx.signal);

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
          config: cliCommand({
            summary: "Inspect or update PR Samurai settings from the CLI",
            options: {
              set: {
                type: "string",
                description: "Set a single key=value (e.g. --set repositories=octocat or --set authMode=gh-cli)",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON",
              },
            },
            run: async (input) => {
              if (input.options.set) {
                const eqIdx = input.options.set.indexOf("=");
                if (eqIdx <= 0) {
                  throw new PluginCliError("Expected --set key=value.", {
                    code: "invalid_config_set",
                  });
                }
                const key = input.options.set.slice(0, eqIdx).trim();
                const value = input.options.set.slice(eqIdx + 1);
                const patch = parseCliConfigAssignment(key, value);
                await writeSettingsPatch(patch);
              }
              const panel = await buildPanelState();
              if (input.options.json) {
                return { exitCode: 0, stdout: JSON.stringify(panel, null, 2) + "\n" };
              }
              const s = panel.settings;
              const lines = [
                `authMode = ${s.authMode}`,
                `pollingEnabled = ${s.pollingEnabled}`,
                `pollIntervalMinutes = ${s.pollIntervalMinutes}`,
                `repositories = ${JSON.stringify(s.repositories)}`,
                `allowedAuthors = ${JSON.stringify(s.allowedAuthors)}`,
                `reviewOnOpen = ${s.reviewOnOpen}`,
                `triggerPatterns = ${JSON.stringify(s.triggerPatterns)}`,
                `personaPreset = ${s.personaPreset}`,
                `customPersonaPrompt = ${JSON.stringify(s.customPersonaPrompt)}`,
                `reviewLanguage = ${s.reviewLanguage}`,
                `reviewContextMode = ${s.reviewContextMode}`,
                `castframePath = ${JSON.stringify(s.castframePath)}`,
              ];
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
                githubAppConnected: Boolean(config.appId && config.privateKeyPath),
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
                reviewContextMode: config.reviewContextMode,
                providerId: config.providerId,
                model: config.model,
                reasoningLevel: config.reasoningLevel,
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

              const watched = [
                ...config.owners,
                ...config.includeRepos,
                ...config.ignoreRepos.map((r) => `-${r}`),
              ];
              const lines = [
                `${PLUGIN_IDENTITY.displayName} (${bb.pluginId})`,
                `Auth mode: ${config.authMode}${
                  config.authMode === "github-app"
                    ? config.appId
                      ? ` (App ID ${config.appId}${config.botLogin ? `, @${config.botLogin}[bot]` : ""})`
                      : " (not connected)"
                    : ""
                }`,
                `Polling: ${config.pollingEnabled ? `enabled (every ${config.pollIntervalMinutes}m)` : "disabled"}`,
                `Repositories: ${watched.length > 0 ? watched.join(", ") : "(none)"}`,
                `Allowed authors: ${config.allowedAuthors.length > 0 ? config.allowedAuthors.join(", ") : "(empty — fail-closed)"}`,
                `Persona preset: ${config.personaPreset} (language: ${config.reviewLanguage})`,
                `Context mode: ${config.reviewContextMode}`,
                `Harness / Model: ${config.providerId ?? "BB default"}${config.model ? ` / ${config.model}` : ""}${
                  config.reasoningLevel ? ` (${config.reasoningLevel})` : ""
                }`,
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
                    `  - ${run.id} | ${run.repo}#${run.prNumber} @ ${run.headSha.slice(0, 7) || "unknown"} | ${run.status}${
                      run.verdict ? ` (${run.verdict}, ${run.inlineCount} inline)` : ""
                    }${run.threadId ? ` [${run.threadId}]` : ""}${run.error ? ` | error: ${run.error}` : ""}`,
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
                  hint: "Connect a GitHub App in BB Settings → PR Samurai, run `bb pr-samurai setup-app`, or set authMode=gh-cli.",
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
            summary: "CLI 1-click GitHub App setup via the official GitHub App Manifest Flow (no webhooks)",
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
                    await persistCompletedAppSetup(result);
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
                  `Tip: you can also use the native "Connect GitHub App" button inside BB Settings → PR Samurai without exposing any port.`,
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

function parseCliBoolean(key: string, value: string): boolean {
  const norm = value.trim().toLowerCase();
  if (norm === "true" || norm === "1") return true;
  if (norm === "false" || norm === "0") return false;
  throw new PluginCliError(`${key} must be 'true' or 'false'.`, {
    code: "invalid_config_value",
  });
}

function parseCliConfigAssignment(key: string, value: string): Partial<RawPluginSettings> {
  switch (key) {
    case "authMode":
      if (value !== "github-app" && value !== "gh-cli") {
        throw new PluginCliError("authMode must be 'github-app' or 'gh-cli'.", {
          code: "invalid_config_value",
        });
      }
      return { authMode: value };
    case "pollingEnabled":
      return { pollingEnabled: parseCliBoolean("pollingEnabled", value) };
    case "pollIntervalMinutes": {
      const n = Number.parseInt(value, 10);
      if (!Number.isFinite(n) || n < 1 || n > 60) {
        throw new PluginCliError("pollIntervalMinutes must be an integer between 1 and 60.", {
          code: "invalid_config_value",
        });
      }
      return { pollIntervalMinutes: n };
    }
    case "repositories":
      return { repositories: value };
    case "allowedAuthors":
      return { allowedAuthors: value };
    case "reviewOnOpen":
      return { reviewOnOpen: parseCliBoolean("reviewOnOpen", value) };
    case "triggerPatterns":
      return { triggerPatterns: value };
    case "personaPreset":
      if (
        value !== "shogun-samurai" &&
        value !== "calm-sensei" &&
        value !== "neutral-engineer" &&
        value !== "custom"
      ) {
        throw new PluginCliError(
          "personaPreset must be shogun-samurai, calm-sensei, neutral-engineer, or custom.",
          { code: "invalid_config_value" },
        );
      }
      return { personaPreset: value };
    case "customPersonaPrompt":
      return { customPersonaPrompt: value };
    case "reviewLanguage":
      if (value !== "auto" && value !== "en" && value !== "ru") {
        throw new PluginCliError("reviewLanguage must be auto, en, or ru.", {
          code: "invalid_config_value",
        });
      }
      return { reviewLanguage: value };
    case "reviewContextMode":
      if (value !== "local-checkout" && value !== "diff-only") {
        throw new PluginCliError("reviewContextMode must be local-checkout or diff-only.", {
          code: "invalid_config_value",
        });
      }
      return { reviewContextMode: value };
    case "castframePath":
      return { castframePath: value };
    default:
      throw new PluginCliError(`Unknown config key: ${key}`, {
        code: "unknown_config_key",
      });
  }
}

function combineAbortSignals(a: AbortSignal, b?: AbortSignal): AbortSignal {
  return b ? AbortSignal.any([a, b]) : a;
}

/**
 * Wait for a server-side promise while allowing the CLI caller to disconnect/timeout
 * cleanly without aborting the underlying server work.
 */
async function raceWithCallerSignal<T>(promise: Promise<T>, callerSignal?: AbortSignal): Promise<T> {
  if (!callerSignal) return promise;
  if (callerSignal.aborted) {
    throw new PluginCliError("CLI client disconnected while review continues on the bb server.", {
      code: "client_disconnected",
    });
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        new PluginCliError("CLI client disconnected while review continues on the bb server.", {
          code: "client_disconnected",
        }),
      );
    };
    callerSignal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      callerSignal.removeEventListener("abort", onAbort);
    }
  }
}

export default createPlugin();
