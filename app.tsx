import {
  definePluginApp,
  experimental_useProviders,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  PluginSettingsDto,
  ProviderModelItem,
  RpcAuthTestResult,
  SettingsPanelState,
  rpcContract,
} from "./contract.ts";

const STATE_CHANNEL = "state-changed";

const INPUT_CLS =
  "w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground transition-colors focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";
const MONO_INPUT_CLS =
  "w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground transition-colors focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";
const PRIMARY_BTN_CLS =
  "rounded-md bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50";
const SECONDARY_BTN_CLS =
  "rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";
const SUMMARY_CLS =
  "cursor-pointer select-none rounded-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

function SamuraiKamonIcon({ className = "h-4 w-4 shrink-0" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M12 9.4C9.5 8.1 6.2 5.9 2.0 1.7C4.2 1.5 5.6 2.2 6.5 3.4C7.0 2.4 7.8 2.1 8.4 2.5C7.9 4.1 9.5 6.4 12 7.8C14.5 6.4 16.1 4.1 15.6 2.5C16.2 2.1 17.0 2.4 17.5 3.4C18.4 2.2 19.8 1.5 22.0 1.7C17.8 5.9 14.5 8.1 12 9.4Z"
        fill="currentColor"
      />
      <path
        d="M8.8 7.5A4.6 4.6 0 0 1 15.2 7.5C14.1 8.2 13.0 8.6 12 8.8C11.0 8.6 9.9 8.2 8.8 7.5Z"
        fill="currentColor"
      />
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M6.8 10.6C8.5 10.0 10.3 9.9 12 10.4C13.7 9.9 15.5 10.0 17.2 10.6L19.8 10.2L20.5 13.0L19.2 13.9L20.4 17.5C18.8 18.2 17.2 18.3 15.9 18.0L16.3 12.6C14.8 12.1 13.4 12.0 12 12.5C10.6 12.0 9.2 12.1 7.7 12.6L8.1 18.0C6.8 18.3 5.2 18.2 3.6 17.5L4.8 13.9L3.5 13.0L4.2 10.2L6.8 10.6ZM12 10.7L11.3 11.4L12 12.1L12.7 11.4L12 10.7Z"
        fill="currentColor"
      />
      <path
        d="M8.1 14.8L10.3 15.3L12 14.5L13.7 15.3L15.9 14.8L15.3 17.5L12 19.1L8.7 17.5Z"
        fill="currentColor"
      />
      <path
        d="M8.4 20.5Q12 21.7 15.6 20.5L16.0 22.1Q12 23.3 8.0 22.1Z"
        fill="currentColor"
      />
    </svg>
  );
}

function SaveStatusIndicator({
  isDirty,
  saving,
  savedMsg,
  saveError,
}: {
  isDirty: boolean;
  saving: boolean;
  savedMsg: string | null;
  saveError: string | null;
}) {
  return (
    <span role="status" aria-live="polite" className="inline-flex items-center gap-2 text-xs">
      {isDirty && !saving ? (
        <span className="inline-flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
          Unsaved changes
        </span>
      ) : null}
      {savedMsg ? (
        <span className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
          {savedMsg}
        </span>
      ) : null}
      {saveError ? <span className="text-destructive">{saveError}</span> : null}
    </span>
  );
}

function usePanelState() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<SettingsPanelState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const reload = useCallback(async () => {
    const reqId = ++seqRef.current;
    try {
      const next = await rpc.call("getSettingsPanelState", null);
      if (reqId !== seqRef.current) return;
      setState(next);
      setError(null);
    } catch (err) {
      if (reqId !== seqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === seqRef.current) setLoading(false);
    }
  }, [rpc]);

  const applyState = useCallback((next: SettingsPanelState) => {
    seqRef.current += 1;
    setState(next);
    setError(null);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useRealtime(STATE_CHANNEL, () => {
    void reload();
  });

  return { state, loading, error, reload, setState: applyState };
}

function submitManifestFormToGitHub(actionUrl: string, manifestJson: string): void {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = actionUrl;
  form.target = "_blank";
  form.style.display = "none";

  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = manifestJson;
  form.appendChild(input);

  document.body.appendChild(form);
  form.submit();
  form.remove();
}

function normalizeHandleLines(raw: string): string {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim().replace(/^@+/, ""))
    .filter(Boolean)
    .join("\n");
}

function normalizeRepoLines(raw: string): string {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim().replace(/^@+/, ""))
    .filter(Boolean)
    .join("\n");
}

function LoadErrorCard({
  label,
  error,
  onRetry,
}: {
  label: string;
  error: string;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-card p-4 text-xs text-destructive">
      <span>
        Could not load {label}: {error}
      </span>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-md border border-destructive/40 px-2.5 py-1 font-medium text-destructive hover:bg-destructive/10"
      >
        Retry
      </button>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Section 1: Connect GitHub (status, readiness checklist, 1-click setup)    */
/* -------------------------------------------------------------------------- */

function GitHubConnectionSection() {
  const rpc = useRpc<typeof rpcContract>();
  const { state, loading, error, reload, setState } = usePanelState();

  const [appName, setAppName] = useState("pr-samurai");
  const [org, setOrg] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [savingMode, setSavingMode] = useState(false);
  const [savingManual, setSavingManual] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [manualAppId, setManualAppId] = useState("");
  const [manualKeyPath, setManualKeyPath] = useState("");
  const [authResult, setAuthResult] = useState<RpcAuthTestResult | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!state) return;
    setManualAppId(state.githubApp.appId);
    setManualKeyPath(state.githubApp.privateKeyPath);
  }, [state?.githubApp.appId, state?.githubApp.privateKeyPath]);

  const handleAuthModeChange = async (mode: "github-app" | "gh-cli") => {
    if (!state || state.authMode === mode) return;
    setSavingMode(true);
    setActionError(null);
    setAuthResult(null);
    setNotice(null);
    setConfirmDisconnect(false);
    try {
      const next = await rpc.call("saveSettings", { authMode: mode });
      setState(next);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMode(false);
    }
  };

  const handleOneClickConnect = async () => {
    setConnecting(true);
    setActionError(null);
    setNotice(null);
    try {
      const payload: { origin: string; appName?: string; org?: string } = {
        origin: window.location.origin,
      };
      if (appName.trim()) payload.appName = appName.trim();
      if (org.trim()) payload.org = org.trim();
      const prepared = await rpc.call("prepareAppSetup", payload);
      submitManifestFormToGitHub(prepared.actionUrl, prepared.manifestJson);
      setNotice(
        "Opened GitHub in a new tab. Confirm app creation there — credentials will appear here automatically.",
      );
    } catch (err) {
      setActionError(
        `${err instanceof Error ? err.message : String(err)} Check the app name and try again.`,
      );
    } finally {
      setConnecting(false);
    }
  };

  const handleTestAuth = async () => {
    setTesting(true);
    setActionError(null);
    try {
      const res = await rpc.call("testAuth", null);
      setAuthResult(res);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleSaveManual = async () => {
    if (!manualAppId.trim() || !manualKeyPath.trim()) {
      setActionError("Enter both your numeric GitHub App ID and the local .pem key path.");
      return;
    }
    setSavingManual(true);
    setActionError(null);
    setNotice(null);
    try {
      const next = await rpc.call("saveManualApp", {
        appId: manualAppId.trim(),
        privateKeyPath: manualKeyPath.trim(),
      });
      setState(next);
      setNotice("Saved GitHub App credentials. Run Test Connection to verify access.");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingManual(false);
    }
  };

  const handleDisconnect = async () => {
    setSavingManual(true);
    setActionError(null);
    setNotice(null);
    setAuthResult(null);
    setConfirmDisconnect(false);
    try {
      const next = await rpc.call("saveManualApp", { disconnect: true });
      setState(next);
      setNotice("Disconnected GitHub App. Connect a new app or switch to gh CLI to resume reviews.");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingManual(false);
    }
  };

  if (loading && !state) {
    return (
      <div className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        Loading PR Samurai status…
      </div>
    );
  }

  if (error && !state) {
    return <LoadErrorCard label="GitHub connection" error={error} onRetry={() => void reload()} />;
  }

  const app = state!.githubApp;
  const isGhCli = state!.authMode === "gh-cli";
  const hasAuth = isGhCli || app.connected;
  const hasRepos =
    state!.settings.repositories.trim().length > 0 &&
    !state!.pollingIssues.some((issue) => /repositories/i.test(issue));
  const hasAuthors =
    state!.settings.allowedAuthors.trim().length > 0 &&
    !state!.pollingIssues.some((issue) => /allowedAuthors/i.test(issue));
  const isReady = hasAuth && hasRepos && hasAuthors && state!.pollingIssues.length === 0;

  const oneClickForm = (
    <div className="space-y-2.5 rounded-md border border-border/70 bg-surface-recessed p-3">
      <div className="text-xs font-medium text-foreground">1-Click GitHub App Setup</div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1 text-xs text-muted-foreground">
          <span>App name</span>
          <input
            type="text"
            value={appName}
            onChange={(e) => setAppName(e.target.value)}
            placeholder="pr-samurai-yourname"
            maxLength={34}
            className={INPUT_CLS}
          />
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          <span>Organization (optional)</span>
          <input
            type="text"
            value={org}
            onChange={(e) => setOrg(e.target.value)}
            placeholder="Blank = personal"
            maxLength={64}
            className={INPUT_CLS}
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <button
          type="button"
          onClick={() => void handleOneClickConnect()}
          disabled={connecting}
          className={PRIMARY_BTN_CLS}
        >
          {connecting
            ? "Preparing…"
            : app.connected
              ? "Replace GitHub App →"
              : "Connect GitHub App →"}
        </button>
        <span className="text-xs text-muted-foreground">
          Contents: read · Issues &amp; PRs: write · Webhooks: off.
        </span>
      </div>
    </div>
  );

  return (
    <div className="space-y-4 rounded-lg border border-border bg-card p-4">
      {isReady ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs">
          <span className="inline-flex items-center gap-2 font-medium text-emerald-700 dark:text-emerald-300">
            <SamuraiKamonIcon className="h-4 w-4 shrink-0" />
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
            {state!.activeReviews > 0
              ? `Reviewing ${state!.activeReviews} PR${state!.activeReviews > 1 ? "s" : ""}…`
              : state!.pollingEnabled
                ? `Ready · Polling every ${state!.settings.pollIntervalMinutes}m`
                : "Connected · Polling off"}
          </span>
          <span className="rounded border border-emerald-500/25 bg-background/60 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
            {state!.settings.reviewContextMode === "local-checkout" ? "Full checkout" : "Diff only"}
          </span>
        </div>
      ) : (
        <div className="space-y-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs">
          <div className="inline-flex items-center gap-2 font-medium text-amber-800 dark:text-amber-200">
            <SamuraiKamonIcon className="h-4 w-4 shrink-0" />
            <span>Required before polling starts</span>
          </div>
          <ul className="space-y-0.5 pl-6 text-amber-900/90 dark:text-amber-200/90">
            <li className={hasAuth ? "text-emerald-700 dark:text-emerald-300" : undefined}>
              <span className="mr-1.5 font-mono">{hasAuth ? "✓" : "○"}</span>Connect GitHub
            </li>
            <li className={hasRepos ? "text-emerald-700 dark:text-emerald-300" : undefined}>
              <span className="mr-1.5 font-mono">{hasRepos ? "✓" : "○"}</span>Add repositories
            </li>
            <li className={hasAuthors ? "text-emerald-700 dark:text-emerald-300" : undefined}>
              <span className="mr-1.5 font-mono">{hasAuthors ? "✓" : "○"}</span>Add allowed authors
            </li>
          </ul>
          {state!.pollingIssues.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-10 pt-1 text-[11px] text-amber-900/85 dark:text-amber-200/85">
              {state!.pollingIssues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Auth mode segmented toggle + connection pill + primary verification/install actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="radiogroup"
            aria-label="Authentication method"
            className="inline-flex rounded-md border border-border bg-surface-recessed p-0.5 text-xs"
          >
            <button
              type="button"
              role="radio"
              aria-checked={!isGhCli}
              disabled={savingMode}
              onClick={() => void handleAuthModeChange("github-app")}
              className={`rounded px-2.5 py-1 font-medium transition-colors ${
                !isGhCli
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              GitHub App
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={isGhCli}
              disabled={savingMode}
              onClick={() => void handleAuthModeChange("gh-cli")}
              className={`rounded px-2.5 py-1 font-medium transition-colors ${
                isGhCli
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              gh CLI
            </button>
          </div>

          {isGhCli ? (
            <span className="rounded-full border border-border bg-surface-recessed px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
              Posts COMMENT only
            </span>
          ) : app.connected ? (
            <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
              Connected{app.slug ? ` as @${app.slug}[bot]` : ""} · App ID {app.appId}
            </span>
          ) : (
            <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-600 dark:text-amber-400">
              Not connected
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!isGhCli && app.connected && app.installUrl ? (
            <a
              href={app.installUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90"
            >
              Install / Manage Repos →
            </a>
          ) : null}
          <button
            type="button"
            onClick={() => void handleTestAuth()}
            disabled={testing || (!isGhCli && !app.connected)}
            title={
              !isGhCli && !app.connected
                ? "Connect a GitHub App first to verify authentication"
                : undefined
            }
            className={SECONDARY_BTN_CLS}
          >
            {testing ? "Testing…" : "Test Connection"}
          </button>
        </div>
      </div>

      {/* Progressive disclosure: show 1-click setup prominently when unconfigured, fold when already connected */}
      {!isGhCli ? (
        <>
          {!app.connected ? (
            oneClickForm
          ) : (
            <details className="text-xs">
              <summary className={SUMMARY_CLS}>
                Replace GitHub App or inspect key path
              </summary>
              <div className="mt-2.5 space-y-2.5">
                {app.privateKeyPath ? (
                  <p className="truncate font-mono text-xs text-muted-foreground">
                    Local key: {app.privateKeyPath}
                  </p>
                ) : null}
                {oneClickForm}
              </div>
            </details>
          )}

          <details className="text-xs">
            <summary className={SUMMARY_CLS}>
              Manual GitHub App credentials &amp; disconnect
            </summary>
            <div className="mt-3 space-y-2.5 rounded-md border border-border/70 bg-surface-recessed p-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="space-y-1 text-xs text-muted-foreground">
                  <span>
                    App ID <span className="text-destructive" aria-hidden="true">*</span>
                  </span>
                  <input
                    type="text"
                    required
                    value={manualAppId}
                    onChange={(e) => setManualAppId(e.target.value)}
                    placeholder="123456"
                    className={MONO_INPUT_CLS}
                  />
                </label>
                <label className="space-y-1 text-xs text-muted-foreground">
                  <span>
                    Private key (.pem) path <span className="text-destructive" aria-hidden="true">*</span>
                  </span>
                  <input
                    type="text"
                    required
                    value={manualKeyPath}
                    onChange={(e) => setManualKeyPath(e.target.value)}
                    placeholder="~/.bb/secrets/pr-samurai.pem"
                    className={MONO_INPUT_CLS}
                  />
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleSaveManual()}
                  disabled={savingManual}
                  className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-60"
                >
                  {savingManual ? "Saving…" : "Save Credentials"}
                </button>
                {app.connected ? (
                  confirmDisconnect ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-destructive">Disconnect this App?</span>
                      <button
                        type="button"
                        onClick={() => void handleDisconnect()}
                        disabled={savingManual}
                        className="rounded-md bg-destructive px-2.5 py-1 text-xs font-semibold text-destructive-foreground hover:opacity-90 disabled:opacity-60"
                      >
                        Disconnect
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDisconnect(false)}
                        className="rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-accent"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDisconnect(true)}
                      disabled={savingManual}
                      className="rounded-md border border-destructive/40 px-3 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-60"
                    >
                      Disconnect App
                    </button>
                  )
                ) : null}
              </div>
            </div>
          </details>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          Uses local <code>gh</code> CLI. Posts <code>COMMENT</code> only.
        </p>
      )}

      {notice ? <p className="text-xs text-muted-foreground">{notice}</p> : null}
      {actionError ? <p className="text-xs text-destructive">{actionError}</p> : null}

      {authResult ? (
        <div
          className={`rounded-md border px-3 py-2 text-xs ${
            authResult.ok
              ? "border-emerald-500/40 bg-emerald-500/10 text-foreground"
              : "border-destructive/40 bg-destructive/10 text-destructive"
          }`}
        >
          <div className="font-medium">
            {authResult.ok ? "Connection verified" : "Connection failed"}
            {authResult.login ? ` · ${authResult.login}` : ""}
          </div>
          <div className="mt-0.5 text-muted-foreground">{authResult.detail}</div>
          {authResult.installations.length > 0 ? (
            <div className="mt-1 text-muted-foreground">
              Installed on:{" "}
              {authResult.installations.map((i) => `${i.account} (#${i.id})`).join(", ")}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Section 2: Watch Repositories & Polling                                   */
/* -------------------------------------------------------------------------- */

function WatchingAndPollingSection() {
  const rpc = useRpc<typeof rpcContract>();
  const { state, loading, error, reload, setState } = usePanelState();

  const [repositories, setRepositories] = useState("");
  const [allowedAuthors, setAllowedAuthors] = useState("");
  const [pollingEnabled, setPollingEnabled] = useState(true);
  const [pollIntervalMinutes, setPollIntervalMinutes] = useState(2);
  const [reviewOnOpen, setReviewOnOpen] = useState(false);
  const [triggerPatterns, setTriggerPatterns] = useState("@pr-samurai\n@bot");
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!state) return;
    const s = state.settings;
    setRepositories(s.repositories);
    setAllowedAuthors(s.allowedAuthors);
    setPollingEnabled(s.pollingEnabled);
    setPollIntervalMinutes(s.pollIntervalMinutes);
    setReviewOnOpen(s.reviewOnOpen);
    setTriggerPatterns(s.triggerPatterns);
  }, [
    state?.settings.repositories,
    state?.settings.allowedAuthors,
    state?.settings.pollingEnabled,
    state?.settings.pollIntervalMinutes,
    state?.settings.reviewOnOpen,
    state?.settings.triggerPatterns,
  ]);

  const isDirty = useMemo(() => {
    if (!state) return false;
    const s = state.settings;
    return (
      repositories !== s.repositories ||
      allowedAuthors !== s.allowedAuthors ||
      pollingEnabled !== s.pollingEnabled ||
      pollIntervalMinutes !== s.pollIntervalMinutes ||
      reviewOnOpen !== s.reviewOnOpen ||
      triggerPatterns !== s.triggerPatterns
    );
  }, [state, repositories, allowedAuthors, pollingEnabled, pollIntervalMinutes, reviewOnOpen, triggerPatterns]);

  const handleSave = async () => {
    setSaving(true);
    setSavedMsg(null);
    setSaveError(null);
    try {
      const cleanedRepos = normalizeRepoLines(repositories);
      const cleanedAuthors = normalizeHandleLines(allowedAuthors);
      const clampedInterval = Math.min(60, Math.max(1, Math.trunc(Number(pollIntervalMinutes) || 2)));
      const next = await rpc.call("saveSettings", {
        repositories: cleanedRepos,
        allowedAuthors: cleanedAuthors,
        pollingEnabled,
        pollIntervalMinutes: clampedInterval,
        reviewOnOpen,
        triggerPatterns,
      });
      setState(next);
      setSavedMsg("Saved.");
    } catch (err) {
      setSaveError(`${err instanceof Error ? err.message : String(err)} Try saving again.`);
    } finally {
      setSaving(false);
    }
  };

  if (loading && !state) {
    return (
      <div className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        Loading repository settings…
      </div>
    );
  }

  if (error && !state) {
    return <LoadErrorCard label="repository settings" error={error} onRetry={() => void reload()} />;
  }

  return (
    <div className="space-y-4 rounded-lg border border-border bg-card p-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">
            Repositories <span className="text-destructive" aria-hidden="true">*</span>
          </span>
          <textarea
            rows={3}
            required
            value={repositories}
            onChange={(e) => {
              setRepositories(e.target.value);
              setSavedMsg(null);
            }}
            placeholder={"octocat\norg/repo\n-octocat/skip-repo"}
            className={MONO_INPUT_CLS}
          />
          <span className="block text-[11px]">
            <code>owner</code>, <code>owner/repo</code>, or <code>-owner/repo</code> (exclude).
          </span>
        </label>

        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">
            Allowed authors <span className="text-destructive" aria-hidden="true">*</span>
          </span>
          <textarea
            rows={3}
            required
            value={allowedAuthors}
            onChange={(e) => {
              setAllowedAuthors(e.target.value);
              setSavedMsg(null);
            }}
            placeholder="your-github-username"
            className={MONO_INPUT_CLS}
          />
          <span className="block text-[11px]">
            Only these GitHub users can trigger reviews.
          </span>
        </label>
      </div>

      <div className="grid grid-cols-1 gap-3 rounded-md border border-border/70 bg-surface-recessed p-3 sm:grid-cols-3">
        <label className="flex items-center gap-2.5 text-xs text-foreground">
          <input
            type="checkbox"
            checked={pollingEnabled}
            onChange={(e) => {
              setPollingEnabled(e.target.checked);
              setSavedMsg(null);
            }}
            className="h-4 w-4 rounded border-input"
          />
          <span>
            <strong className="block">Auto-poll PRs</strong>
            <span className="text-[11px] text-muted-foreground">Check open PRs in background</span>
          </span>
        </label>

        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Interval (min)</span>
          <input
            type="number"
            min={1}
            max={60}
            value={pollIntervalMinutes}
            disabled={!pollingEnabled}
            onChange={(e) => {
              setPollIntervalMinutes(Number(e.target.value));
              setSavedMsg(null);
            }}
            className="w-full rounded-md border border-input bg-background px-2.5 py-1 text-sm text-foreground disabled:opacity-50"
          />
        </label>

        <label className="flex items-center gap-2.5 text-xs text-foreground">
          <input
            type="checkbox"
            checked={reviewOnOpen}
            onChange={(e) => {
              setReviewOnOpen(e.target.checked);
              setSavedMsg(null);
            }}
            className="h-4 w-4 rounded border-input"
          />
          <span>
            <strong className="block">Auto-review new PRs</strong>
            <span className="text-[11px] text-muted-foreground">Without @mention</span>
          </span>
        </label>
      </div>

      <details className="text-xs">
        <summary className={SUMMARY_CLS}>
          Trigger phrases (@pr-samurai, @bot)
        </summary>
        <div className="mt-2 space-y-1">
          <textarea
            rows={3}
            value={triggerPatterns}
            onChange={(e) => {
              setTriggerPatterns(e.target.value);
              setSavedMsg(null);
            }}
            className={MONO_INPUT_CLS}
          />
          <p className="text-[11px] text-muted-foreground">
            One per line: <code>@handle</code>, phrase, or <code>/regex/i</code>.
          </p>
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving || !isDirty}
          className={PRIMARY_BTN_CLS}
        >
          {saving ? "Saving…" : "Save Repository Settings"}
        </button>
        <SaveStatusIndicator
          isDirty={isDirty}
          saving={saving}
          savedMsg={savedMsg}
          saveError={saveError}
        />
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Section 3: Review Style (Basic day-one controls with segmented pickers)   */
/* -------------------------------------------------------------------------- */

const PERSONA_OPTIONS: Array<{
  id: PluginSettingsDto["personaPreset"];
  label: string;
  hint: string;
}> = [
  { id: "shogun-samurai", label: "Shogun Samurai", hint: "Direct, dignified Bushido craft" },
  { id: "calm-sensei", label: "Calm Sensei", hint: "Restrained mentor tone" },
  { id: "neutral-engineer", label: "Neutral Engineer", hint: "Plain staff-engineer prose" },
  { id: "custom", label: "Custom", hint: "Your own voice prompt" },
];

const LANGUAGE_OPTIONS: Array<{
  id: PluginSettingsDto["reviewLanguage"];
  label: string;
}> = [
  { id: "auto", label: "Auto (match author)" },
  { id: "en", label: "English" },
];

function ReviewStyleSection() {
  const rpc = useRpc<typeof rpcContract>();
  const { state, loading, error, reload, setState } = usePanelState();

  const [personaPreset, setPersonaPreset] =
    useState<PluginSettingsDto["personaPreset"]>("shogun-samurai");
  const [reviewLanguage, setReviewLanguage] =
    useState<PluginSettingsDto["reviewLanguage"]>("auto");
  const [customPersonaPrompt, setCustomPersonaPrompt] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!state) return;
    const s = state.settings;
    setPersonaPreset(s.personaPreset);
    setReviewLanguage(s.reviewLanguage);
    setCustomPersonaPrompt(s.customPersonaPrompt);
  }, [
    state?.settings.personaPreset,
    state?.settings.reviewLanguage,
    state?.settings.customPersonaPrompt,
  ]);

  const isDirty = useMemo(() => {
    if (!state) return false;
    const s = state.settings;
    return (
      personaPreset !== s.personaPreset ||
      reviewLanguage !== s.reviewLanguage ||
      customPersonaPrompt !== s.customPersonaPrompt
    );
  }, [state, personaPreset, reviewLanguage, customPersonaPrompt]);

  const handleSave = async () => {
    setSaving(true);
    setSavedMsg(null);
    setSaveError(null);
    try {
      const next = await rpc.call("saveSettings", {
        personaPreset,
        reviewLanguage,
        customPersonaPrompt,
      });
      setState(next);
      setSavedMsg("Saved.");
    } catch (err) {
      setSaveError(`${err instanceof Error ? err.message : String(err)} Try saving again.`);
    } finally {
      setSaving(false);
    }
  };

  if (loading && !state) {
    return (
      <div className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        Loading style settings…
      </div>
    );
  }

  if (error && !state) {
    return <LoadErrorCard label="review style" error={error} onRetry={() => void reload()} />;
  }

  const activePersona = PERSONA_OPTIONS.find((p) => p.id === personaPreset);

  return (
    <div className="space-y-4 rounded-lg border border-border bg-card p-4">
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
          <span className="font-medium text-foreground">Reviewer voice</span>
          {activePersona ? (
            <span className="text-muted-foreground">{activePersona.hint}</span>
          ) : null}
        </div>
        <div
          role="radiogroup"
          aria-label="Reviewer voice"
          className="grid grid-cols-2 gap-1.5 rounded-md border border-border bg-surface-recessed p-1 text-xs sm:grid-cols-4"
        >
          {PERSONA_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={personaPreset === opt.id}
              onClick={() => {
                setPersonaPreset(opt.id);
                setSavedMsg(null);
              }}
              className={`rounded px-2.5 py-1.5 text-center font-medium transition-colors ${
                personaPreset === opt.id
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="text-xs font-medium text-foreground">Reply language</div>
        <div
          role="radiogroup"
          aria-label="Reply language"
          className="inline-flex flex-wrap gap-1 rounded-md border border-border bg-surface-recessed p-1 text-xs"
        >
          {LANGUAGE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={reviewLanguage === opt.id}
              onClick={() => {
                setReviewLanguage(opt.id);
                setSavedMsg(null);
              }}
              className={`rounded px-3 py-1 font-medium transition-colors ${
                reviewLanguage === opt.id
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {personaPreset === "custom" ? (
        <label className="block space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">
            Custom reviewer prompt <span className="text-destructive" aria-hidden="true">*</span>
          </span>
          <textarea
            rows={3}
            required
            maxLength={4096}
            value={customPersonaPrompt}
            onChange={(e) => {
              setCustomPersonaPrompt(e.target.value);
              setSavedMsg(null);
            }}
            placeholder="Describe how PR Samurai should speak and what tone to use…"
            className={INPUT_CLS}
          />
        </label>
      ) : (
        <details className="text-xs" open={customPersonaPrompt.trim().length > 0}>
          <summary className={SUMMARY_CLS}>
            Additional style instructions (optional)
          </summary>
          <textarea
            rows={2}
            maxLength={4096}
            value={customPersonaPrompt}
            onChange={(e) => {
              setCustomPersonaPrompt(e.target.value);
              setSavedMsg(null);
            }}
            placeholder="Optional extra instructions appended to the chosen voice…"
            className={`mt-2 ${INPUT_CLS}`}
          />
        </details>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving || !isDirty}
          className={PRIMARY_BTN_CLS}
        >
          {saving ? "Saving…" : "Save Review Style"}
        </button>
        <SaveStatusIndicator
          isDirty={isDirty}
          saving={saving}
          savedMsg={savedMsg}
          saveError={saveError}
        />
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Section 4: Engine, Context & Advanced Rules (single unified Save + Reset) */
/* -------------------------------------------------------------------------- */

function EngineAndAdvancedSection() {
  const rpc = useRpc<typeof rpcContract>();
  const { providers } = experimental_useProviders();
  const { state, loading, error, reload, setState } = usePanelState();

  const [reviewContextMode, setReviewContextMode] =
    useState<PluginSettingsDto["reviewContextMode"]>("local-checkout");
  const [castframePath, setCastframePath] = useState("");
  const [providerId, setProviderId] = useState<string>("");
  const [model, setModel] = useState<string>("");
  const [reasoningLevel, setReasoningLevel] = useState<string>("");
  const [models, setModels] = useState<ProviderModelItem[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!state) return;
    setReviewContextMode(state.settings.reviewContextMode);
    setCastframePath(state.settings.castframePath);
    setProviderId(state.modelConfig.providerId ?? "");
    setModel(state.modelConfig.model ?? "");
    setReasoningLevel(state.modelConfig.reasoningLevel ?? "");
  }, [
    state?.settings.reviewContextMode,
    state?.settings.castframePath,
    state?.modelConfig.providerId,
    state?.modelConfig.model,
    state?.modelConfig.reasoningLevel,
  ]);

  useEffect(() => {
    if (!providerId) {
      setModels([]);
      setModelsError(null);
      return;
    }
    let cancelled = false;
    setModelsLoading(true);
    setModelsError(null);
    void rpc
      .call("listProviderModels", { providerId })
      .then((res) => {
        if (cancelled) return;
        setModels(res.models);
        setModelsError(res.error);
      })
      .catch((err) => {
        if (cancelled) return;
        setModels([]);
        setModelsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [providerId, rpc]);

  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === providerId) ?? null,
    [providers, providerId],
  );

  const reasoningOptions = useMemo(() => {
    const fromProvider = selectedProvider?.reasoningLevels ?? [];
    if (fromProvider.length > 0) {
      return fromProvider.map((r) => ({ id: r.id, label: r.label }));
    }
    return [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "XHigh" },
    ];
  }, [selectedProvider]);

  const isDirty = useMemo(() => {
    if (!state) return false;
    return (
      reviewContextMode !== state.settings.reviewContextMode ||
      castframePath.trim() !== state.settings.castframePath ||
      (providerId || null) !== state.modelConfig.providerId ||
      (providerId ? model || null : null) !== state.modelConfig.model ||
      (reasoningLevel || null) !== state.modelConfig.reasoningLevel
    );
  }, [state, reviewContextMode, castframePath, providerId, model, reasoningLevel]);

  const isAtDefaults =
    reviewContextMode === "local-checkout" &&
    castframePath.trim() === "" &&
    providerId === "" &&
    model === "" &&
    reasoningLevel === "";

  const handleSave = async () => {
    setSaving(true);
    setSavedMsg(null);
    setSaveError(null);
    try {
      await rpc.call("saveSettings", {
        reviewContextMode,
        castframePath: castframePath.trim(),
      });
      const next = await rpc.call("saveModelConfig", {
        providerId: providerId || null,
        model: providerId ? model || null : null,
        reasoningLevel: reasoningLevel || null,
      });
      setState(next);
      setSavedMsg("Saved.");
    } catch (err) {
      setSaveError(`${err instanceof Error ? err.message : String(err)} Try saving again.`);
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefaults = async () => {
    setSaving(true);
    setSavedMsg(null);
    setSaveError(null);
    try {
      await rpc.call("saveSettings", {
        reviewContextMode: "local-checkout",
        castframePath: "",
      });
      const next = await rpc.call("saveModelConfig", {
        providerId: null,
        model: null,
        reasoningLevel: null,
      });
      setState(next);
      setSavedMsg("Reset to defaults.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading && !state) {
    return (
      <div className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        Loading engine &amp; advanced settings…
      </div>
    );
  }

  if (error && !state) {
    return (
      <LoadErrorCard
        label="engine & advanced settings"
        error={error}
        onRetry={() => void reload()}
      />
    );
  }

  return (
    <div className="space-y-4 rounded-lg border border-border bg-card p-4">
      {/* Segmented control for the 2-option review context mode */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
          <span className="font-medium text-foreground">Code context</span>
          <span className="text-muted-foreground">
            {reviewContextMode === "local-checkout"
              ? "Reads full repo in a temporary worktree."
              : "Reads PR diff only (faster, no clone)."}
          </span>
        </div>
        <div
          role="radiogroup"
          aria-label="Code context"
          className="inline-flex flex-wrap gap-1 rounded-md border border-border bg-surface-recessed p-1 text-xs"
        >
          <button
            type="button"
            role="radio"
            aria-checked={reviewContextMode === "local-checkout"}
            onClick={() => {
              setReviewContextMode("local-checkout");
              setSavedMsg(null);
            }}
            className={`rounded px-3 py-1 font-medium transition-colors ${
              reviewContextMode === "local-checkout"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Full checkout
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={reviewContextMode === "diff-only"}
            onClick={() => {
              setReviewContextMode("diff-only");
              setSavedMsg(null);
            }}
            className={`rounded px-3 py-1 font-medium transition-colors ${
              reviewContextMode === "diff-only"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Diff only
          </button>
        </div>
      </div>

      {/* Harness, Model & Reasoning (dynamic 6+ options -> select) */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Harness</span>
          <select
            value={providerId}
            onChange={(e) => {
              setProviderId(e.target.value);
              setModel("");
              setReasoningLevel("");
              setSavedMsg(null);
              setSaveError(null);
            }}
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground"
          >
            <option value="">BB default</option>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.displayName}
                {p.available ? "" : " (unavailable)"}
              </option>
            ))}
          </select>
        </label>

        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">
            Model{modelsLoading ? " (loading…)" : ""}
          </span>
          {models.length > 0 ? (
            <select
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                setSavedMsg(null);
              }}
              disabled={!providerId}
              className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground disabled:opacity-50"
            >
              <option value="">Harness default</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                  {m.isDefault ? " (default)" : ""}
                </option>
              ))}
              {model && !models.some((m) => m.id === model) ? (
                <option value={model}>{model}</option>
              ) : null}
            </select>
          ) : (
            <input
              type="text"
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                setSavedMsg(null);
              }}
              disabled={!providerId}
              placeholder={providerId ? "Harness default" : "Pick a harness to override"}
              className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground disabled:opacity-50"
            />
          )}
        </label>

        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Reasoning level</span>
          <select
            value={reasoningLevel}
            onChange={(e) => {
              setReasoningLevel(e.target.value);
              setSavedMsg(null);
            }}
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground"
          >
            <option value="">Default</option>
            {reasoningOptions.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
            {reasoningLevel && !reasoningOptions.some((r) => r.id === reasoningLevel) ? (
              <option value={reasoningLevel}>{reasoningLevel}</option>
            ) : null}
          </select>
        </label>
      </div>

      {modelsError ? (
        <p className="text-xs text-muted-foreground">
          Could not fetch model list ({modelsError}); you can type a model ID or keep the harness
          default.
        </p>
      ) : null}

      <details className="text-xs" open={castframePath.trim().length > 0}>
        <summary className={SUMMARY_CLS}>
          Castframe rules (optional)
        </summary>
        <div className="mt-2 space-y-1">
          <input
            type="text"
            value={castframePath}
            onChange={(e) => {
              setCastframePath(e.target.value);
              setSavedMsg(null);
            }}
            placeholder="v0.58.0, owner/repo@ref, or local path"
            className={INPUT_CLS}
          />
          <p className="text-[11px] text-muted-foreground">
            Blank = built-in rules.
          </p>
        </div>
      </details>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving || !isDirty}
            className={PRIMARY_BTN_CLS}
          >
            {saving ? "Saving…" : "Save Engine & Advanced"}
          </button>
          <SaveStatusIndicator
            isDirty={isDirty}
            saving={saving}
            savedMsg={savedMsg}
            saveError={saveError}
          />
        </div>

        {!isAtDefaults ? (
          <button
            type="button"
            onClick={() => void handleResetDefaults()}
            disabled={saving}
            className="rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
          >
            Reset to defaults
          </button>
        ) : null}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "github-connection",
    title: "1. Connect GitHub",
    description: "GitHub authentication and status.",
    component: GitHubConnectionSection,
  });

  app.slots.settingsSection({
    id: "watching-and-polling",
    title: "2. Watch Repositories",
    description: "Watched repos, allowed authors, and polling.",
    component: WatchingAndPollingSection,
  });

  app.slots.settingsSection({
    id: "review-style",
    title: "3. Review Style",
    description: "Reviewer voice and reply language.",
    component: ReviewStyleSection,
  });

  app.slots.settingsSection({
    id: "engine-advanced",
    title: "4. Engine & Advanced",
    description: "Code context, harness/model, and rules.",
    component: EngineAndAdvancedSection,
  });
});
