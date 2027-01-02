import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  createRequestSignal,
  expandHomePath,
  readHttpErrorDetail,
  type FetchLike,
} from "./github-auth.ts";
import { PLUGIN_IDENTITY } from "./identity.ts";

export interface GitHubAppManifest {
  name: string;
  url: string;
  hook_attributes: {
    url: string;
    active: boolean;
  };
  redirect_url: string;
  public: boolean;
  default_permissions: {
    contents: "read";
    issues: "write";
    pull_requests: "write";
  };
  default_events: string[];
}

export interface ConvertedGitHubApp {
  id: number;
  slug: string;
  name: string;
  htmlUrl: string;
  installUrl: string;
  ownerLogin: string | null;
  pem: string;
}

export interface SetupCompletedResult {
  appId: string;
  slug: string;
  name: string;
  htmlUrl: string;
  installUrl: string;
  ownerLogin: string | null;
  privateKeyPath: string;
  settingsSaved: boolean;
  completedAt: string;
}

export type SetupSessionState =
  | { status: "idle" }
  | {
      status: "waiting";
      port: number;
      localUrl: string;
      publicUrl: string | null;
      appName: string;
      org: string | null;
      startedAt: string;
      expiresAt: string;
    }
  | {
      status: "completed";
      result: SetupCompletedResult;
    }
  | {
      status: "failed";
      error: string;
      failedAt: string;
    };

export interface StartSetupOptions {
  appName?: string;
  org?: string;
  port?: number;
  publicUrl?: string;
  keyPath?: string;
  timeoutSeconds?: number;
  saveSettings?: boolean;
  apiBaseUrl?: string;
  fetchImpl?: FetchLike;
  onCompleted?: (result: SetupCompletedResult) => Promise<void>;
}

const DEFAULT_TIMEOUT_SEC = 600;
const SAFE_HOST_RE = /^[a-z0-9.-]+(:\d{1,5})?$/i;
const SAFE_SLUG_RE = /[^a-z0-9._-]+/gi;
const HOMEPAGE_URL = "https://github.com/valykhin/bb-plugin-pr-samurai";

/** Build the minimal least-privilege GitHub App manifest with webhooks disabled. */
export function buildAppManifest(options: {
  appName: string;
  redirectUrl: string;
}): GitHubAppManifest {
  const cleanName = sanitizeAppName(options.appName);
  // Strip any query/fragment so GitHub accepts redirect_url strictly.
  const parsed = new URL(options.redirectUrl);
  parsed.search = "";
  parsed.hash = "";

  return {
    name: cleanName,
    url: HOMEPAGE_URL,
    hook_attributes: {
      url: "https://example.invalid/pr-samurai-no-webhook",
      active: false,
    },
    redirect_url: parsed.toString(),
    public: false,
    default_permissions: {
      contents: "read",
      issues: "write",
      pull_requests: "write",
    },
    default_events: [],
  };
}

export function sanitizeAppName(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/\s+/g, " ");
  if (!trimmed) return PLUGIN_IDENTITY.cliName;
  return trimmed.slice(0, 34);
}

/**
 * Determine the public origin for `redirect_url` from either an explicit `--public-url`
 * or the incoming HTTP request's `X-Forwarded-Host` / `Host` headers (so both local
 * `127.0.0.1` browsers and remote `bb connect expose` tunnels work seamlessly).
 */
export function resolveRequestOrigin(
  req: Pick<IncomingMessage, "headers">,
  boundPort: number,
  explicitPublicUrl?: string | null,
): string {
  if (explicitPublicUrl?.trim()) {
    const parsed = new URL(explicitPublicUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Invalid --public-url protocol: ${parsed.protocol} (expected http or https).`);
    }
    return parsed.origin;
  }

  const forwardedHost = firstHeaderToken(req.headers["x-forwarded-host"]);
  const rawHost = forwardedHost || firstHeaderToken(req.headers.host);
  if (!rawHost || !SAFE_HOST_RE.test(rawHost)) {
    return `http://127.0.0.1:${boundPort}`;
  }

  const hostLower = rawHost.toLowerCase();
  const isLoopback =
    hostLower === "localhost" ||
    hostLower.startsWith("localhost:") ||
    hostLower === "127.0.0.1" ||
    hostLower.startsWith("127.0.0.1:");

  const forwardedProto = firstHeaderToken(req.headers["x-forwarded-proto"]).toLowerCase();
  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : isLoopback
        ? "http"
        : "https";

  return `${proto}://${rawHost}`;
}

function firstHeaderToken(value: string | string[] | undefined): string {
  if (!value) return "";
  const raw = Array.isArray(value) ? value[0] ?? "" : value;
  return raw.split(",")[0]?.trim() ?? "";
}

/** Exchange the temporary GitHub App manifest `code` for the created app ID, slug, and PEM key. */
export async function exchangeManifestCode(
  code: string,
  options?: { apiBaseUrl?: string; fetchImpl?: FetchLike; signal?: AbortSignal },
): Promise<ConvertedGitHubApp> {
  const trimmedCode = code.trim();
  if (!trimmedCode || trimmedCode.length > 256 || !/^[a-zA-Z0-9._-]+$/.test(trimmedCode)) {
    throw new Error("Invalid manifest conversion code received from GitHub.");
  }

  const apiBaseUrl = (options?.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchImpl = options?.fetchImpl ?? fetch;

  const response = await fetchImpl(
    `${apiBaseUrl}/app-manifests/${encodeURIComponent(trimmedCode)}/conversions`,
    {
      method: "POST",
      signal: createRequestSignal(options?.signal, DEFAULT_HTTP_TIMEOUT_MS),
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": PLUGIN_IDENTITY.userAgent,
      },
    },
  );

  if (!response.ok) {
    const detail = await readHttpErrorDetail(response);
    throw new Error(`GitHub App manifest conversion failed (${response.status}): ${detail}`);
  }

  const data = (await response.json()) as {
    id?: number;
    slug?: string;
    name?: string;
    html_url?: string;
    pem?: string;
    owner?: { login?: string } | null;
  };

  if (typeof data.id !== "number" || !Number.isFinite(data.id) || data.id <= 0) {
    throw new Error("GitHub manifest conversion response missing a valid numeric app id.");
  }
  const slug = (data.slug ?? "").trim();
  if (!slug) {
    throw new Error("GitHub manifest conversion response missing app slug.");
  }
  const pem = (data.pem ?? "").trim();
  if (!pem.includes("-----BEGIN") || !pem.includes("PRIVATE KEY-----")) {
    throw new Error("GitHub manifest conversion response missing a valid PEM private key.");
  }

  const htmlUrl = (data.html_url ?? `https://github.com/apps/${encodeURIComponent(slug)}`).trim();
  const installUrl = `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;

  return {
    id: data.id,
    slug,
    name: (data.name ?? slug).trim(),
    htmlUrl,
    installUrl,
    ownerLogin: data.owner?.login?.trim() || null,
    pem,
  };
}

/** Write the downloaded PEM private key with restrictive `0600` permissions (never logs key bytes). */
export function savePrivateKeyFile(slug: string, pem: string, customPath?: string): string {
  const safeSlug = slug.replace(SAFE_SLUG_RE, "-").replace(/^-+|-+$/g, "") || PLUGIN_IDENTITY.cliName;
  const targetPath = customPath?.trim()
    ? expandHomePath(customPath.trim())
    : join(homedir(), ".bb", "secrets", `${safeSlug}.pem`);

  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  writeFileSync(targetPath, pem.trimEnd() + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(targetPath, 0o600);
  } catch {
    // Best-effort on Windows filesystems where POSIX chmod bits are ignored.
  }
  return targetPath;
}

export function buildGitHubManifestActionUrl(state: string, org: string | null): string {
  const base = org
    ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`
    : "https://github.com/settings/apps/new";
  return `${base}?state=${encodeURIComponent(state)}`;
}

export function verifyCsrfState(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

interface PendingCallbackState {
  state: string;
  expiresAtMs: number;
  used: boolean;
}

/**
 * Tracks single-use CSRF state tokens for the native BB Settings UI (`bb.http` callback route).
 */
export class BrowserManifestSetupStore {
  private readonly pending = new Map<string, PendingCallbackState>();

  prepare(options: {
    appName?: string;
    org?: string;
    redirectUrl: string;
    ttlMs?: number;
  }): { actionUrl: string; manifestJson: string; redirectUrl: string; state: string } {
    this.pruneExpired();
    const state = randomBytes(16).toString("hex");
    const ttlMs = options.ttlMs ?? 15 * 60_000;
    this.pending.set(state, {
      state,
      expiresAtMs: Date.now() + ttlMs,
      used: false,
    });

    const org = options.org?.trim().replace(/^@/, "") || null;
    const manifest = buildAppManifest({
      appName: sanitizeAppName(options.appName),
      redirectUrl: options.redirectUrl,
    });
    return {
      actionUrl: buildGitHubManifestActionUrl(state, org),
      manifestJson: JSON.stringify(manifest),
      redirectUrl: manifest.redirect_url,
      state,
    };
  }

  /** Atomically consume a valid, unexpired single-use state token (constant-time comparison). */
  consume(candidateState: string): boolean {
    this.pruneExpired();
    const trimmed = candidateState.trim();
    if (!trimmed) return false;
    for (const [key, entry] of this.pending.entries()) {
      if (verifyCsrfState(entry.state, trimmed)) {
        if (entry.used || entry.expiresAtMs <= Date.now()) {
          this.pending.delete(key);
          return false;
        }
        entry.used = true;
        this.pending.delete(key);
        return true;
      }
    }
    return false;
  }

  clear(): void {
    this.pending.clear();
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.pending.entries()) {
      if (entry.used || entry.expiresAtMs <= now) {
        this.pending.delete(key);
      }
    }
  }
}

/**
 * Manages a single short-lived loopback HTTP server for the one-click GitHub App Manifest Flow.
 */
export class GitHubAppSetupManager {
  private server: Server | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private state: SetupSessionState = { status: "idle" };
  private converting = false;

  getStatus(): SetupSessionState {
    return this.state;
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    const active = this.server;
    this.server = null;
    this.converting = false;
    if (active) {
      await new Promise<void>((resolve) => {
        active.close(() => resolve());
        active.closeIdleConnections?.();
        active.closeAllConnections?.();
      });
    }
    if (this.state.status === "waiting") {
      this.state = { status: "idle" };
    }
  }

  async start(options: StartSetupOptions): Promise<Extract<SetupSessionState, { status: "waiting" }>> {
    await this.stop();

    const appName = sanitizeAppName(options.appName);
    const org = options.org?.trim().replace(/^@/, "") || null;
    let explicitPublicUrl: string | null = null;
    if (options.publicUrl?.trim()) {
      const parsed = new URL(options.publicUrl.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(
          `Invalid --public-url protocol: ${parsed.protocol} (expected http or https).`,
        );
      }
      explicitPublicUrl = parsed.origin;
    }
    const timeoutSec = clampInt(options.timeoutSeconds ?? DEFAULT_TIMEOUT_SEC, 30, 900, DEFAULT_TIMEOUT_SEC);
    const csrfState = randomBytes(16).toString("hex");
    const requestedPort = options.port ?? 0;
    if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
      throw new Error(`Invalid port: ${requestedPort} (expected 0 or 1..65535).`);
    }

    let boundPort = requestedPort;

    const server = createServer((req, res) => {
      void this.handleRequest(req, res, {
        server,
        boundPort,
        appName,
        org,
        explicitPublicUrl,
        csrfState,
        keyPath: options.keyPath,
        saveSettings: options.saveSettings !== false,
        apiBaseUrl: options.apiBaseUrl,
        fetchImpl: options.fetchImpl,
        onCompleted: options.onCompleted,
      }).catch((err) => {
        if (!res.headersSent && !res.writableEnded) {
          const msg = err instanceof Error ? err.message : String(err);
          sendHtml(res, 500, renderErrorPageHtml(msg));
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPort, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo | null;
    boundPort = addr?.port ?? requestedPort;
    const startedAt = new Date();
    const expiresAt = new Date(startedAt.getTime() + timeoutSec * 1000);

    this.server = server;
    this.converting = false;
    this.state = {
      status: "waiting",
      port: boundPort,
      localUrl: `http://127.0.0.1:${boundPort}`,
      publicUrl: explicitPublicUrl,
      appName,
      org,
      startedAt: startedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };

    this.timer = setTimeout(() => {
      if (this.state.status === "waiting") {
        this.state = {
          status: "failed",
          error: `GitHub App setup timed out after ${timeoutSec}s before callback was received.`,
          failedAt: new Date().toISOString(),
        };
      }
      void this.stop();
    }, timeoutSec * 1000);
    this.timer.unref?.();

    return this.state;
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: {
      server: Server;
      boundPort: number;
      appName: string;
      org: string | null;
      explicitPublicUrl: string | null;
      csrfState: string;
      keyPath?: string;
      saveSettings: boolean;
      apiBaseUrl?: string;
      fetchImpl?: FetchLike;
      onCompleted?: (result: SetupCompletedResult) => Promise<void>;
    },
  ): Promise<void> {
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${ctx.boundPort}`);
    } catch {
      sendHtml(res, 400, renderErrorPageHtml("Malformed request URL."));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/") {
      const origin = resolveRequestOrigin(req, ctx.boundPort, ctx.explicitPublicUrl);
      const manifest = buildAppManifest({
        appName: ctx.appName,
        redirectUrl: `${origin}/callback`,
      });
      const actionUrl = buildGitHubManifestActionUrl(ctx.csrfState, ctx.org);
      sendHtml(res, 200, renderStartPageHtml({ appName: manifest.name, org: ctx.org, actionUrl, manifest }));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/callback") {
      const returnedState = reqUrl.searchParams.get("state") ?? "";
      const code = reqUrl.searchParams.get("code") ?? "";

      if (!returnedState || !verifyCsrfState(ctx.csrfState, returnedState)) {
        sendHtml(
          res,
          400,
          renderErrorPageHtml("Invalid or missing CSRF state parameter. Please restart setup."),
        );
        return;
      }

      if (!code.trim()) {
        sendHtml(
          res,
          400,
          renderErrorPageHtml("GitHub did not return an authorization code. Please restart setup."),
        );
        return;
      }

      if (this.converting) {
        sendHtml(
          res,
          409,
          renderErrorPageHtml("Manifest conversion is already in progress. Check `bb pr-samurai setup-app --status`."),
        );
        return;
      }

      this.converting = true;
      try {
        const converted = await exchangeManifestCode(code, {
          apiBaseUrl: ctx.apiBaseUrl,
          fetchImpl: ctx.fetchImpl,
        });
        const privateKeyPath = savePrivateKeyFile(converted.slug, converted.pem, ctx.keyPath);
        const result: SetupCompletedResult = {
          appId: String(converted.id),
          slug: converted.slug,
          name: converted.name,
          htmlUrl: converted.htmlUrl,
          installUrl: converted.installUrl,
          ownerLogin: converted.ownerLogin,
          privateKeyPath,
          settingsSaved: false,
          completedAt: new Date().toISOString(),
        };

        if (ctx.saveSettings && ctx.onCompleted) {
          await ctx.onCompleted(result);
          result.settingsSaved = true;
        }

        this.state = { status: "completed", result };
        sendHtml(res, 200, renderSuccessPageHtml(result));

        // Allow the browser response to flush before tearing down the one-shot server.
        this.scheduleClose(ctx.server);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.state = {
          status: "failed",
          error: message,
          failedAt: new Date().toISOString(),
        };
        sendHtml(res, 500, renderErrorPageHtml(message));
        this.scheduleClose(ctx.server);
      }
      return;
    }

    res.statusCode = 404;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Not Found");
  }

  private scheduleClose(ownerServer: Server): void {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
    }
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      if (this.server === ownerServer) {
        void this.stop();
      }
    }, 1500);
    this.closeTimer.unref?.();
  }
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(html);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const KAMON_MARK_SVG = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 9.4C9.5 8.1 6.2 5.9 2.0 1.7C4.2 1.5 5.6 2.2 6.5 3.4C7.0 2.4 7.8 2.1 8.4 2.5C7.9 4.1 9.5 6.4 12 7.8C14.5 6.4 16.1 4.1 15.6 2.5C16.2 2.1 17.0 2.4 17.5 3.4C18.4 2.2 19.8 1.5 22.0 1.7C17.8 5.9 14.5 8.1 12 9.4Z" fill="currentColor"/><path d="M8.8 7.5A4.6 4.6 0 0 1 15.2 7.5C14.1 8.2 13.0 8.6 12 8.8C11.0 8.6 9.9 8.2 8.8 7.5Z" fill="currentColor"/><path fill-rule="evenodd" clip-rule="evenodd" d="M6.8 10.6C8.5 10.0 10.3 9.9 12 10.4C13.7 9.9 15.5 10.0 17.2 10.6L19.8 10.2L20.5 13.0L19.2 13.9L20.4 17.5C18.8 18.2 17.2 18.3 15.9 18.0L16.3 12.6C14.8 12.1 13.4 12.0 12 12.5C10.6 12.0 9.2 12.1 7.7 12.6L8.1 18.0C6.8 18.3 5.2 18.2 3.6 17.5L4.8 13.9L3.5 13.0L4.2 10.2L6.8 10.6ZM12 10.7L11.3 11.4L12 12.1L12.7 11.4L12 10.7Z" fill="currentColor"/><path d="M8.1 14.8L10.3 15.3L12 14.5L13.7 15.3L15.9 14.8L15.3 17.5L12 19.1L8.7 17.5Z" fill="currentColor"/><path d="M8.4 20.5Q12 21.7 15.6 20.5L16.0 22.1Q12 23.3 8.0 22.1Z" fill="currentColor"/></svg>`;

function brandHeaderHtml(): string {
  return `<div class="brand"><span class="kamon">${KAMON_MARK_SVG}</span><span class="eyebrow">PR SAMURAI · BB PLUGIN</span></div>`;
}

function baseStyles(): string {
  return `
    :root { --bg:#F6F3EC; --card:#EDE8DD; --text:#111315; --muted:#544F49; --border:#E3DDD0; --border-ctl:#6B655D; --accent:#B82923; --accent-h:#96201B; --on-accent:#FCFBF8; --ok:#1B6846; --danger:#A82020; --shadow:0 4px 12px -2px rgba(17,19,21,0.12); }
    @media (prefers-color-scheme: dark) {
      :root { --bg:#111315; --card:#1A1D21; --text:#F6F3EC; --muted:#C7C1B7; --border:#272C32; --border-ctl:#9B948A; --accent:#E85D55; --accent-h:#F27B74; --on-accent:#111315; --ok:#52CC92; --danger:#F26B6B; --shadow:0 4px 16px -2px rgba(0,0,0,0.45); }
    }
    * { box-sizing: border-box; }
    body { margin:0; padding:40px 16px; background:var(--bg); color:var(--text); font-family:Inter,ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif; line-height:1.55; -webkit-font-smoothing:antialiased; }
    .card { max-width:560px; margin:0 auto; background:var(--card); border:1px solid var(--border); border-radius:14px; padding:28px; box-shadow:var(--shadow); }
    .brand { display:flex; align-items:center; gap:10px; margin-bottom:18px; padding-bottom:14px; border-bottom:1px solid var(--border); }
    .kamon { display:grid; place-items:center; width:36px; height:36px; border-radius:8px; background:var(--bg); border:1px solid var(--accent); color:var(--text); flex-shrink:0; }
    .eyebrow { font-family:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:0.74rem; font-weight:600; letter-spacing:0.12em; color:var(--accent); }
    h1 { margin:0 0 8px; font-size:1.45rem; letter-spacing:-0.025em; line-height:1.2; }
    p { margin:0 0 16px; color:var(--muted); font-size:0.94rem; }
    ul { margin:0 0 22px; padding-left:20px; font-size:0.9rem; }
    li { margin-bottom:6px; }
    code { font-family:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:0.84rem; padding:2px 6px; border-radius:5px; background:var(--bg); border:1px solid var(--border); }
    a { color:var(--accent); }
    .btn { display:inline-block; padding:11px 18px; border:0; border-radius:8px; background:var(--accent); color:var(--on-accent); font-weight:600; font-size:0.94rem; text-decoration:none; cursor:pointer; }
    .btn:hover { background:var(--accent-h); }
    .ok { color:var(--ok); font-weight:600; }
    .err { color:var(--danger); font-weight:600; }
    .meta { margin-top:16px; margin-bottom:0; font-size:0.82rem; color:var(--muted); }
  `;
}

export function renderStartPageHtml(options: {
  appName: string;
  org: string | null;
  actionUrl: string;
  manifest: GitHubAppManifest;
}): string {
  const manifestJson = JSON.stringify(options.manifest);
  const scopeLabel = options.org
    ? `Organization <code>${escapeHtml(options.org)}</code>`
    : "Your personal GitHub account";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>PR Samurai — 1-Click GitHub App Setup</title>
  <style>${baseStyles()}</style>
</head>
<body>
  <main class="card">
    ${brandHeaderHtml()}
    <h1>GitHub App Setup</h1>
    <p>Create a personal GitHub App with pre-configured minimal permissions and no webhooks. GitHub will return the App ID and private key directly to your local bb instance.</p>
    <ul>
      <li><strong>App name:</strong> <code>${escapeHtml(options.appName)}</code> (${scopeLabel})</li>
      <li><strong>Visibility:</strong> Private (only on your account)</li>
      <li><strong>Webhooks:</strong> Disabled (local polling via bb)</li>
      <li><strong>Permissions:</strong> <code>Contents: read</code> · <code>Issues: write</code> · <code>Pull requests: write</code></li>
    </ul>
    <form method="POST" action="${escapeHtml(options.actionUrl)}">
      <input type="hidden" name="manifest" value="${escapeHtml(manifestJson)}">
      <button class="btn" type="submit">Create GitHub App on GitHub →</button>
    </form>
    <p class="meta">Tip: if the app name is already taken on GitHub, GitHub will let you tweak the name right on the confirmation screen.</p>
  </main>
</body>
</html>`;
}

export function renderSuccessPageHtml(result: SetupCompletedResult): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>PR Samurai — App Created</title>
  <style>${baseStyles()}</style>
</head>
<body>
  <main class="card">
    ${brandHeaderHtml()}
    <h1>GitHub App Connected</h1>
    <p class="ok">Saved private key locally and configured PR Samurai in bb.</p>
    <ul>
      <li><strong>App:</strong> <code>@${escapeHtml(result.slug)}[bot]</code> (ID <code>${escapeHtml(result.appId)}</code>)</li>
      <li><strong>Private key saved to:</strong> <code>${escapeHtml(result.privateKeyPath)}</code></li>
      <li><strong>BB settings updated:</strong> ${result.settingsSaved ? "Yes (<code>authMode=github-app</code>)" : "Skipped (<code>--no-save</code>)"}</li>
    </ul>
    <p>Final step: install the App on the repositories you want PR Samurai to review.</p>
    <a class="btn" href="${escapeHtml(result.installUrl)}" rel="noopener noreferrer">Install App on GitHub →</a>
    <p class="meta">Optional: upload <code>assets/avatar.png</code> in your App's <a href="${escapeHtml(result.htmlUrl)}" rel="noopener noreferrer">Display Information</a> (badge background <code>#090B10</code>). You can close this tab after installing.</p>
  </main>
</body>
</html>`;
}

export function renderErrorPageHtml(message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>PR Samurai — Setup Error</title>
  <style>${baseStyles()}</style>
</head>
<body>
  <main class="card">
    ${brandHeaderHtml()}
    <h1 class="err">GitHub App Setup Failed</h1>
    <p>${escapeHtml(message)}</p>
    <p class="meta">Run <code>bb pr-samurai setup-app</code> again to start a fresh setup session.</p>
  </main>
</body>
</html>`;
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
