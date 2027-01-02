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

/* -------------------------------------------------------------------------- */
/*  Section 1: GitHub Connection (auth mode, 1-click setup, test, manual)     */
/* -------------------------------------------------------------------------- */

function GitHubConnectionSection() {
  const rpc = useRpc<typeof rpcContract>();
  const { state, loading, error, setState } = usePanelState();

  const [appName, setAppName] = useState("pr-samurai");
  const [org, setOrg] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [savingMode, setSavingMode] = useState(false);
  const [savingManual, setSavingManual] = useState(false);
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
        "Opened GitHub in a new tab. Confirm app creation there — credentials will save here automatically.",
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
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
    setSavingManual(true);
    setActionError(null);
    setNotice(null);
    try {
      const next = await rpc.call("saveManualApp", {
        appId: manualAppId.trim(),
        privateKeyPath: manualKeyPath.trim(),
      });
      setState(next);
      setNotice("Saved manual GitHub App credentials.");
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
    try {
      const next = await rpc.call("saveManualApp", { disconnect: true });
      setState(next);
      setNotice("Disconnected GitHub App credentials.");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingManual(false);
    }
  };

  if (loading && !state) {
    return (
      <div className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        Loading GitHub connection…
      </div>
    );
  }

  if (error && !state) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-card p-4 text-sm text-destructive">
        Failed to load PR Samurai status: {error}
      </div>
    );
  }

  const app = state?.githubApp;
  const isGhCli = state?.authMode === "gh-cli";

  return (
    <div className="space-y-4 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-border bg-surface-recessed p-0.5 text-xs">
            <button
              type="button"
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
              disabled={savingMode}
              onClick={() => void handleAuthModeChange("gh-cli")}
              className={`rounded px-2.5 py-1 font-medium transition-colors ${
                isGhCli
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              gh CLI fallback
            </button>
          </div>

          {isGhCli ? (
            <span className="rounded-full border border-border bg-surface-recessed px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
              Posts COMMENT only
            </span>
          ) : app?.connected ? (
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
          {!isGhCli && app?.connected && app.installUrl ? (
            <a
              href={app.installUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
            >
              Install / Manage Repos →
            </a>
          ) : null}
          <button
            type="button"
            onClick={() => void handleTestAuth()}
            disabled={testing}
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-60"
          >
            {testing ? "Testing…" : "Test Connection"}
          </button>
        </div>
      </div>

      {!isGhCli ? (
        <>
          {app?.connected && app.privateKeyPath ? (
            <p className="truncate font-mono text-xs text-muted-foreground">
              Key: {app.privateKeyPath}
            </p>
          ) : null}

          <div className="space-y-2.5 rounded-md border border-border/70 bg-surface-recessed p-3">
            <div className="text-xs font-medium text-foreground">
              1-Click GitHub App Setup (no webhooks, minimal permissions)
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="space-y-1 text-xs text-muted-foreground">
                <span>App name (globally unique on GitHub)</span>
                <input
                  type="text"
                  value={appName}
                  onChange={(e) => setAppName(e.target.value)}
                  placeholder="pr-samurai-yourname"
                  maxLength={34}
                  className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground"
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                <span>Organization (optional — blank for personal)</span>
                <input
                  type="text"
                  value={org}
                  onChange={(e) => setOrg(e.target.value)}
                  placeholder=""
                  maxLength={64}
                  className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground"
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => void handleOneClickConnect()}
                disabled={connecting}
                className="rounded-md bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {connecting
                  ? "Preparing…"
                  : app?.connected
                    ? "Create / Replace GitHub App →"
                    : "Connect GitHub App (1-click) →"}
              </button>
              <span className="text-xs text-muted-foreground">
                Contents (read), Issues (write), Pull requests (write). Webhooks off.
              </span>
            </div>
          </div>

          <details className="text-xs">
            <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
              Manual GitHub App credentials
            </summary>
            <div className="mt-3 space-y-2.5 rounded-md border border-border/70 bg-surface-recessed p-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="space-y-1 text-xs text-muted-foreground">
                  <span>App ID</span>
                  <input
                    type="text"
                    value={manualAppId}
                    onChange={(e) => setManualAppId(e.target.value)}
                    placeholder="123456"
                    className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
                  />
                </label>
                <label className="space-y-1 text-xs text-muted-foreground">
                  <span>Private key (.pem) path</span>
                  <input
                    type="text"
                    value={manualKeyPath}
                    onChange={(e) => setManualKeyPath(e.target.value)}
                    placeholder="~/.bb/secrets/pr-samurai.pem"
                    className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
                  />
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleSaveManual()}
                  disabled={savingManual}
                  className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-60"
                >
                  {savingManual ? "Saving…" : "Save Credentials"}
                </button>
                {app?.connected ? (
                  <button
                    type="button"
                    onClick={() => void handleDisconnect()}
                    disabled={savingManual}
                    className="rounded-md border border-destructive/40 px-3 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-60"
                  >
                    Disconnect
                  </button>
                ) : null}
              </div>
            </div>
          </details>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          Uses your locally authenticated <code>gh</code> CLI account. Quick to test, but GitHub
          only permits <code>COMMENT</code> reviews from the PR author's own account — switch to{" "}
          <strong>GitHub App</strong> for real <code>APPROVE</code> / <code>REQUEST_CHANGES</code>{" "}
          verdicts.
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
            {authResult.ok ? "Auth OK" : "Auth Failed"}
            {authResult.login ? ` · ${authResult.login}` : ""} ({authResult.mode})
          </div>
          <div className="mt-0.5 text-muted-foreground">{authResult.detail}</div>
          {authResult.installations.length > 0 ? (
            <div className="mt-1 text-muted-foreground">
              Installations:{" "}
              {authResult.installations.map((i) => `${i.account} (#${i.id})`).join(", ")}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Section 2: Repositories, Security & Polling                               */
/* -------------------------------------------------------------------------- */

function WatchingAndPollingSection() {
  const rpc = useRpc<typeof rpcContract>();
  const { state, loading, error, setState } = usePanelState();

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

  const handleSave = async () => {
    setSaving(true);
    setSavedMsg(null);
    setSaveError(null);
    try {
      const clampedInterval = Math.min(60, Math.max(1, Math.trunc(Number(pollIntervalMinutes) || 2)));
      const next = await rpc.call("saveSettings", {
        repositories,
        allowedAuthors,
        pollingEnabled,
        pollIntervalMinutes: clampedInterval,
        reviewOnOpen,
        triggerPatterns,
      });
      setState(next);
      setSavedMsg("Saved watching & polling settings.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading && !state) {
    return (
      <div className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        Loading repository &amp; polling settings…
      </div>
    );
  }

  if (error && !state) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-card p-4 text-sm text-destructive">
        Failed to load repository settings: {error}
      </div>
    );
  }

  const issues = state?.pollingIssues ?? [];

  return (
    <div className="space-y-4 rounded-lg border border-border bg-card p-4">
      {pollingEnabled && issues.length > 0 ? (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <strong>Polling paused (fail-closed):</strong> {issues.join(" · ")}
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Repositories / owners</span>
          <textarea
            rows={3}
            value={repositories}
            onChange={(e) => {
              setRepositories(e.target.value);
              setSavedMsg(null);
            }}
            placeholder={"octocat\norg/specific-repo\n-octocat/ignored-repo"}
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
          />
          <span className="block text-[11px]">
            <code>owner</code> (all repos), <code>owner/repo</code>, or <code>-owner/repo</code>{" "}
            (exclude).
          </span>
        </label>

        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Allowed GitHub authors (fail-closed)</span>
          <textarea
            rows={3}
            value={allowedAuthors}
            onChange={(e) => {
              setAllowedAuthors(e.target.value);
              setSavedMsg(null);
            }}
            placeholder="your-github-username"
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
          />
          <span className="block text-[11px]">
            Required for polling. External commenters not listed here cannot burn quota.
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
            <strong className="block">Automatic polling</strong>
            <span className="text-[11px] text-muted-foreground">Watch open PRs in background</span>
          </span>
        </label>

        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Poll interval (min)</span>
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
            <span className="text-[11px] text-muted-foreground">
              Review non-draft PRs without @mention
            </span>
          </span>
        </label>
      </div>

      <details className="text-xs">
        <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
          Trigger patterns (default: @pr-samurai, @bot)
        </summary>
        <div className="mt-2 space-y-1">
          <textarea
            rows={3}
            value={triggerPatterns}
            onChange={(e) => {
              setTriggerPatterns(e.target.value);
              setSavedMsg(null);
            }}
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
          />
          <p className="text-[11px] text-muted-foreground">
            One per line: <code>@pr-samurai</code>, <code>@bot</code> (auto-matches your connected
            GitHub App handle), plain phrases, or <code>/regex/i</code>.
          </p>
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          className="rounded-md bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {saving ? "Saving…" : "Save Watching & Polling"}
        </button>
        {savedMsg ? <span className="text-xs text-muted-foreground">{savedMsg}</span> : null}
        {saveError ? <span className="text-xs text-destructive">{saveError}</span> : null}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Section 3: Review Style & Rules                                           */
/* -------------------------------------------------------------------------- */

function ReviewStyleSection() {
  const rpc = useRpc<typeof rpcContract>();
  const { state, loading, error, setState } = usePanelState();

  const [personaPreset, setPersonaPreset] =
    useState<PluginSettingsDto["personaPreset"]>("shogun-samurai");
  const [reviewLanguage, setReviewLanguage] =
    useState<PluginSettingsDto["reviewLanguage"]>("auto");
  const [reviewContextMode, setReviewContextMode] =
    useState<PluginSettingsDto["reviewContextMode"]>("local-checkout");
  const [castframePath, setCastframePath] = useState("");
  const [customPersonaPrompt, setCustomPersonaPrompt] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!state) return;
    const s = state.settings;
    setPersonaPreset(s.personaPreset);
    setReviewLanguage(s.reviewLanguage);
    setReviewContextMode(s.reviewContextMode);
    setCastframePath(s.castframePath);
    setCustomPersonaPrompt(s.customPersonaPrompt);
  }, [
    state?.settings.personaPreset,
    state?.settings.reviewLanguage,
    state?.settings.reviewContextMode,
    state?.settings.castframePath,
    state?.settings.customPersonaPrompt,
  ]);

  const handleSave = async () => {
    setSaving(true);
    setSavedMsg(null);
    setSaveError(null);
    try {
      const next = await rpc.call("saveSettings", {
        personaPreset,
        reviewLanguage,
        reviewContextMode,
        castframePath: castframePath.trim(),
        customPersonaPrompt,
      });
      setState(next);
      setSavedMsg("Saved review style & rules.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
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
    return (
      <div className="rounded-lg border border-destructive/40 bg-card p-4 text-sm text-destructive">
        Failed to load style settings: {error}
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Reviewer persona</span>
          <select
            value={personaPreset}
            onChange={(e) => {
              setPersonaPreset(e.target.value as PluginSettingsDto["personaPreset"]);
              setSavedMsg(null);
            }}
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground"
          >
            <option value="shogun-samurai">Shogun Samurai (default)</option>
            <option value="calm-sensei">Calm Sensei</option>
            <option value="neutral-engineer">Neutral Engineer</option>
            <option value="custom">Custom prompt</option>
          </select>
        </label>

        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Review language</span>
          <select
            value={reviewLanguage}
            onChange={(e) => {
              setReviewLanguage(e.target.value as PluginSettingsDto["reviewLanguage"]);
              setSavedMsg(null);
            }}
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground"
          >
            <option value="auto">Auto (match author)</option>
            <option value="en">English</option>
            <option value="ru">Russian</option>
          </select>
        </label>

        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Review context</span>
          <select
            value={reviewContextMode}
            onChange={(e) => {
              setReviewContextMode(e.target.value as PluginSettingsDto["reviewContextMode"]);
              setSavedMsg(null);
            }}
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground"
          >
            <option value="local-checkout">Full repo checkout (read-only worktree)</option>
            <option value="diff-only">Diff only (fast, no local clone)</option>
          </select>
        </label>

        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Castframe version (optional)</span>
          <input
            type="text"
            value={castframePath}
            onChange={(e) => {
              setCastframePath(e.target.value);
              setSavedMsg(null);
            }}
            placeholder="v0.58.0 or owner/repo@v0.58.0"
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground"
          />
        </label>
      </div>

      <label className="block space-y-1 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {personaPreset === "custom"
            ? "Custom reviewer persona prompt"
            : "Additional style instructions (optional)"}
        </span>
        <textarea
          rows={2}
          maxLength={4096}
          value={customPersonaPrompt}
          onChange={(e) => {
            setCustomPersonaPrompt(e.target.value);
            setSavedMsg(null);
          }}
          placeholder="Optional extra instructions for tone or review focus…"
          className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground"
        />
      </label>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          className="rounded-md bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {saving ? "Saving…" : "Save Style & Rules"}
        </button>
        {savedMsg ? <span className="text-xs text-muted-foreground">{savedMsg}</span> : null}
        {saveError ? <span className="text-xs text-destructive">{saveError}</span> : null}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Section 4: Reviewer Harness & Model                                       */
/* -------------------------------------------------------------------------- */

function ReviewerModelSection() {
  const rpc = useRpc<typeof rpcContract>();
  const { providers } = experimental_useProviders();
  const { state, loading, error, setState } = usePanelState();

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
    setProviderId(state.modelConfig.providerId ?? "");
    setModel(state.modelConfig.model ?? "");
    setReasoningLevel(state.modelConfig.reasoningLevel ?? "");
  }, [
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

  const handleSave = async () => {
    setSaving(true);
    setSavedMsg(null);
    setSaveError(null);
    try {
      const next = await rpc.call("saveModelConfig", {
        providerId: providerId || null,
        model: providerId ? model || null : null,
        reasoningLevel: reasoningLevel || null,
      });
      setState(next);
      setSavedMsg("Saved reviewer harness & model.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading && !state) {
    return (
      <div className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        Loading model settings…
      </div>
    );
  }

  if (error && !state) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-card p-4 text-sm text-destructive">
        Failed to load reviewer model settings: {error}
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-4">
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
              placeholder={providerId ? "Harness default" : "Pick a harness first"}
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
          Could not fetch model list ({modelsError}); you can still type a model ID or keep default.
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          className="rounded-md bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {saving ? "Saving…" : "Save Harness & Model"}
        </button>
        {savedMsg ? <span className="text-xs text-muted-foreground">{savedMsg}</span> : null}
        {saveError ? <span className="text-xs text-destructive">{saveError}</span> : null}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "github-connection",
    title: "1. GitHub Connection",
    description: "Connect your personal GitHub App in one click or use gh CLI fallback.",
    component: GitHubConnectionSection,
  });

  app.slots.settingsSection({
    id: "watching-and-polling",
    title: "2. Repositories & Polling",
    description: "Choose which repositories to watch, who can trigger reviews, and how often to poll.",
    component: WatchingAndPollingSection,
  });

  app.slots.settingsSection({
    id: "review-style",
    title: "3. Review Style & Rules",
    description: "Configure PR Samurai's voice, reply language, and optional Castframe rules version.",
    component: ReviewStyleSection,
  });

  app.slots.settingsSection({
    id: "reviewer-model",
    title: "4. Reviewer Harness & Model",
    description: "Choose which BB agent harness, model, and reasoning level run hidden review threads.",
    component: ReviewerModelSection,
  });
});
