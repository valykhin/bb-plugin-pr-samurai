import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { PLUGIN_IDENTITY } from "./identity.ts";

export interface GitHubAppCredentials {
  appId: string;
  privateKeyPem: string;
  installationId?: string;
}

export interface InstallationInfo {
  id: number;
  accountLogin: string;
  accountType: string;
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

export interface FetchLike {
  (input: string | URL, init?: RequestInit): Promise<Response>;
}

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const JWT_LIFETIME_SEC = 540; // 9 minutes (GitHub allows up to 10 minutes)
const JWT_CLOCK_DRIFT_SEC = 60;
export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

/** Combine an optional caller AbortSignal with a per-request native timeout signal. */
export function createRequestSignal(
  callerSignal?: AbortSignal,
  timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

/** Extract a concise, safe error summary from a non-2xx GitHub REST API response. */
export async function readHttpErrorDetail(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) return response.statusText || "empty response";
    try {
      const parsed = JSON.parse(text) as { message?: string; errors?: unknown[] };
      if (parsed.message) {
        const extra =
          Array.isArray(parsed.errors) && parsed.errors.length > 0
            ? ` (${JSON.stringify(parsed.errors).slice(0, 200)})`
            : "";
        return `${parsed.message}${extra}`.slice(0, 350);
      }
    } catch {
      // Fall through to plain text slice.
    }
    return text.slice(0, 350);
  } catch {
    return response.statusText || "unreadable response";
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** Expand a leading `~` to the current user's home directory. */
export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

/**
 * Load a GitHub App PEM private key from either the secret setting or a local file.
 * Never includes key bytes in thrown errors.
 */
export function loadPrivateKeyPem(options: {
  privateKeyPath?: string;
  privateKeyPem?: string;
}): string {
  const inline = options.privateKeyPem?.trim() ?? "";
  if (inline) {
    assertLooksLikePrivateKeyPem(inline, "privateKeyPem setting");
    return inline;
  }

  const filePath = options.privateKeyPath?.trim() ?? "";
  if (!filePath) {
    throw new Error(
      "GitHub App private key is not configured. Set privateKeyPath (local .pem file) or privateKeyPem (secret setting).",
    );
  }

  const resolvedPath = expandHomePath(filePath);
  let pem: string;
  try {
    pem = readFileSync(resolvedPath, "utf8").trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "READ_ERROR";
    throw new Error(`Could not read GitHub App private key at ${resolvedPath} (${code}).`);
  }

  assertLooksLikePrivateKeyPem(pem, resolvedPath);
  return pem;
}

function assertLooksLikePrivateKeyPem(pem: string, sourceLabel: string): void {
  if (
    !pem.includes("-----BEGIN") ||
    !pem.includes("PRIVATE KEY-----") ||
    !pem.includes("-----END")
  ) {
    throw new Error(
      `Invalid PEM private key in ${sourceLabel}: expected a PKCS#1 or PKCS#8 PEM private key.`,
    );
  }
}

/**
 * Create an RS256-signed GitHub App JWT using only Node's built-in `node:crypto`.
 */
export function createAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const trimmedAppId = appId.trim();
  if (!trimmedAppId) {
    throw new Error("GitHub App ID is required to sign a JWT.");
  }

  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const payload = Buffer.from(
    JSON.stringify({
      iat: nowSec - JWT_CLOCK_DRIFT_SEC,
      exp: nowSec + JWT_LIFETIME_SEC,
      iss: trimmedAppId,
    }),
    "utf8",
  ).toString("base64url");

  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();

  let signature: string;
  try {
    signature = signer.sign(privateKeyPem, "base64url");
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown crypto error";
    throw new Error(`Failed to sign GitHub App JWT with RSA-SHA256: ${msg}`);
  }

  return `${signingInput}.${signature}`;
}

export class GitHubAppTokenManager {
  private readonly creds: GitHubAppCredentials;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly requestTimeoutMs: number;
  private readonly tokenCache = new Map<number, CachedToken>();
  private readonly inFlightTokens = new Map<number, Promise<string>>();
  private readonly repoInstallationCache = new Map<string, number>();
  private cachedAppSlug: string | null = null;

  constructor(
    creds: GitHubAppCredentials,
    options?: { apiBaseUrl?: string; fetchImpl?: FetchLike; requestTimeoutMs?: number },
  ) {
    this.creds = creds;
    this.apiBaseUrl = (options?.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  }

  private appHeaders(): Record<string, string> {
    const jwt = createAppJwt(this.creds.appId, this.creds.privateKeyPem);
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": PLUGIN_IDENTITY.userAgent,
    };
  }

  private async requestJson<T>(
    path: string,
    init?: RequestInit & { signal?: AbortSignal },
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
      ...init,
      signal: createRequestSignal(init?.signal, this.requestTimeoutMs),
      headers: {
        ...this.appHeaders(),
        ...(init?.headers ?? {}),
      },
    });
    if (!response.ok) {
      const detail = await readHttpErrorDetail(response);
      throw new Error(`GitHub App API ${init?.method ?? "GET"} ${path} failed (${response.status}): ${detail}`);
    }
    return (await response.json()) as T;
  }

  async getAppSlug(signal?: AbortSignal): Promise<string> {
    if (this.cachedAppSlug) return this.cachedAppSlug;
    const data = await this.requestJson<{ slug?: string; name?: string }>("/app", { signal });
    const slug = (data.slug ?? data.name ?? "").trim();
    if (!slug) {
      throw new Error("GitHub /app response did not include an app slug.");
    }
    this.cachedAppSlug = slug;
    return slug;
  }

  async listInstallations(signal?: AbortSignal): Promise<InstallationInfo[]> {
    const out: InstallationInfo[] = [];
    for (let page = 1; page <= 10; page++) {
      const items = await this.requestJson<
        Array<{ id: number; account?: { login?: string; type?: string } | null }>
      >(`/app/installations?per_page=100&page=${page}`, { signal });
      for (const item of items) {
        if (typeof item.id !== "number") continue;
        out.push({
          id: item.id,
          accountLogin: item.account?.login ?? "",
          accountType: item.account?.type ?? "User",
        });
      }
      if (items.length < 100) break;
    }
    return out;
  }

  async resolveInstallationIdForRepo(
    owner: string,
    repo: string,
    signal?: AbortSignal,
  ): Promise<number> {
    if (this.creds.installationId) {
      const explicit = Number.parseInt(this.creds.installationId, 10);
      if (Number.isFinite(explicit) && explicit > 0) return explicit;
      throw new Error(`Invalid installationId: "${this.creds.installationId}" (expected a positive integer).`);
    }

    const key = `${owner}/${repo}`.toLowerCase();
    const cached = this.repoInstallationCache.get(key);
    if (cached !== undefined) return cached;

    const data = await this.requestJson<{ id: number }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
      { signal },
    );
    if (typeof data.id !== "number" || data.id <= 0) {
      throw new Error(`GitHub App is not installed on ${owner}/${repo}.`);
    }
    this.repoInstallationCache.set(key, data.id);
    return data.id;
  }

  async getInstallationToken(installationId: number, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError");
    }

    const cached = this.tokenCache.get(installationId);
    if (cached && cached.expiresAtMs - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
      return cached.token;
    }

    let promise = this.inFlightTokens.get(installationId);
    if (!promise) {
      // Do not bind the shared token refresh to one caller's AbortSignal:
      // per-request timeout still protects the HTTP call, while each caller races its own signal.
      promise = (async () => {
        try {
          const data = await this.requestJson<{ token: string; expires_at: string }>(
            `/app/installations/${installationId}/access_tokens`,
            { method: "POST" },
          );
          const expiresAtMs = Date.parse(data.expires_at);
          this.tokenCache.set(installationId, {
            token: data.token,
            expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + 55 * 60_000,
          });
          return data.token;
        } finally {
          this.inFlightTokens.delete(installationId);
        }
      })();
      this.inFlightTokens.set(installationId, promise);
    }

    return raceWithAbort(promise, signal);
  }
}
