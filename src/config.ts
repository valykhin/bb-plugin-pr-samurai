import { PLUGIN_IDENTITY } from "./identity.ts";
import type {
  AuthMode,
  PersonaPreset,
  ReviewContextMode,
  ReviewLanguageSetting,
} from "./types.ts";

export const DEFAULT_TRIGGER_PATTERNS = `@${PLUGIN_IDENTITY.defaultHandle}\n@bot`;
export const DEFAULT_POLL_INTERVAL_MINUTES = 2;
export const DEFAULT_MAX_CONCURRENCY = 2;
export const DEFAULT_REVIEW_TIMEOUT_SECONDS = 300;
export const DEFAULT_MAX_DIFF_BYTES = 135_000;

export const SETTINGS_KV_KEY = "config:v1:settings";
export const GITHUB_APP_KV_KEY = "config:v1:github-app";
export const MODEL_CONFIG_KV_KEY = "config:v1:model";

export interface StoredGitHubAppConfig {
  appId: string;
  privateKeyPath: string;
  slug: string;
  installUrl: string;
}

export interface StoredModelConfig {
  providerId: string | null;
  model: string | null;
  reasoningLevel: string | null;
}

export interface RawPluginSettings {
  authMode: AuthMode;
  pollingEnabled: boolean;
  pollIntervalMinutes: number;
  repositories: string;
  allowedAuthors: string;
  reviewOnOpen: boolean;
  triggerPatterns: string;
  personaPreset: PersonaPreset;
  customPersonaPrompt: string;
  reviewLanguage: ReviewLanguageSetting;
  reviewContextMode: ReviewContextMode;
  castframePath: string;
}

export const DEFAULT_PLUGIN_SETTINGS: RawPluginSettings = {
  authMode: "github-app",
  pollingEnabled: true,
  pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
  repositories: "",
  allowedAuthors: "",
  reviewOnOpen: false,
  triggerPatterns: DEFAULT_TRIGGER_PATTERNS,
  personaPreset: "shogun-samurai",
  customPersonaPrompt: "",
  reviewLanguage: "auto",
  reviewContextMode: "local-checkout",
  castframePath: "",
};

export interface ResolvedConfig {
  authMode: AuthMode;
  appId: string;
  installationId: string;
  privateKeyPath: string;
  privateKeyPem: string;
  botLogin: string;
  pollingEnabled: boolean;
  pollIntervalMinutes: number;
  owners: string[];
  includeRepos: string[];
  ignoreRepos: string[];
  allowedAuthors: string[];
  triggerPatterns: string[];
  reviewOnOpen: boolean;
  personaPreset: PersonaPreset;
  customPersonaPrompt: string;
  reviewLanguage: ReviewLanguageSetting;
  reviewContextMode: ReviewContextMode;
  projectId: string | null;
  providerId: string | null;
  model: string | null;
  reasoningLevel: string | null;
  castframePath: string | null;
  maxConcurrency: number;
  reviewTimeoutSeconds: number;
  maxDiffBytes: number;
  autoArchiveThreads: boolean;
}

/** Merge a partial stored settings object onto clean defaults. */
export function mergePluginSettings(
  stored: Partial<RawPluginSettings> | null | undefined,
): RawPluginSettings {
  return {
    authMode: stored?.authMode === "gh-cli" ? "gh-cli" : DEFAULT_PLUGIN_SETTINGS.authMode,
    pollingEnabled:
      typeof stored?.pollingEnabled === "boolean"
        ? stored.pollingEnabled
        : DEFAULT_PLUGIN_SETTINGS.pollingEnabled,
    pollIntervalMinutes: clampInt(
      stored?.pollIntervalMinutes ?? DEFAULT_POLL_INTERVAL_MINUTES,
      1,
      60,
      DEFAULT_POLL_INTERVAL_MINUTES,
    ),
    repositories:
      typeof stored?.repositories === "string"
        ? stored.repositories
        : DEFAULT_PLUGIN_SETTINGS.repositories,
    allowedAuthors:
      typeof stored?.allowedAuthors === "string"
        ? stored.allowedAuthors
        : DEFAULT_PLUGIN_SETTINGS.allowedAuthors,
    reviewOnOpen:
      typeof stored?.reviewOnOpen === "boolean"
        ? stored.reviewOnOpen
        : DEFAULT_PLUGIN_SETTINGS.reviewOnOpen,
    triggerPatterns:
      typeof stored?.triggerPatterns === "string"
        ? stored.triggerPatterns
        : DEFAULT_PLUGIN_SETTINGS.triggerPatterns,
    personaPreset: parsePersonaPreset(stored?.personaPreset),
    customPersonaPrompt:
      typeof stored?.customPersonaPrompt === "string"
        ? stored.customPersonaPrompt.slice(0, 4096)
        : DEFAULT_PLUGIN_SETTINGS.customPersonaPrompt,
    reviewLanguage:
      stored?.reviewLanguage === "en" || stored?.reviewLanguage === "ru"
        ? stored.reviewLanguage
        : "auto",
    reviewContextMode:
      stored?.reviewContextMode === "diff-only" ? "diff-only" : "local-checkout",
    castframePath:
      typeof stored?.castframePath === "string"
        ? stored.castframePath
        : DEFAULT_PLUGIN_SETTINGS.castframePath,
  };
}

/** Parse comma- or newline-separated identifiers (trimmed, deduplicated, preserving order). */
export function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\r\n,]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** Parse comma/newline-separated GitHub handles, stripping leading `@`, dropping empties, and deduplicating case-insensitively. */
export function parseHandles(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\r\n,]+/)) {
    const normalized = part.trim().replace(/^@+/, "").trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Parse unified `repositories` entries into owners, explicit `owner/repo` inclusions,
 * and `-owner/repo` exclusions.
 */
export function parseRepositoriesSetting(raw: string | undefined): {
  owners: string[];
  includeRepos: string[];
  ignoreRepos: string[];
} {
  const owners: string[] = [];
  const includeRepos: string[] = [];
  const ignoreRepos: string[] = [];
  const seenOwners = new Set<string>();
  const seenInclude = new Set<string>();
  const seenIgnore = new Set<string>();

  for (const part of parseList(raw)) {
    const isNegated = part.startsWith("-");
    const cleaned = (isNegated ? part.slice(1) : part).trim().replace(/^@+/, "");
    if (!cleaned) continue;

    if (cleaned.includes("/")) {
      const normalized = cleaned.toLowerCase();
      if (isNegated) {
        if (!seenIgnore.has(normalized)) {
          seenIgnore.add(normalized);
          ignoreRepos.push(normalized);
        }
      } else if (!seenInclude.has(normalized)) {
        seenInclude.add(normalized);
        includeRepos.push(normalized);
      }
    } else if (!isNegated) {
      const key = cleaned.toLowerCase();
      if (!seenOwners.has(key)) {
        seenOwners.add(key);
        owners.push(cleaned);
      }
    }
  }

  return { owners, includeRepos, ignoreRepos };
}

/** Parse newline-separated trigger patterns (commas may appear inside regexes, so split by line only). */
export function parseLines(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function parsePersonaPreset(raw: string | undefined): PersonaPreset {
  if (
    raw === "shogun-samurai" ||
    raw === "calm-sensei" ||
    raw === "neutral-engineer" ||
    raw === "custom"
  ) {
    return raw;
  }
  return "shogun-samurai";
}

export function resolveConfig(
  raw: RawPluginSettings,
  stored?: {
    githubApp?: StoredGitHubAppConfig | null;
    modelConfig?: StoredModelConfig | null;
  },
): ResolvedConfig {
  const authMode: AuthMode = raw.authMode === "gh-cli" ? "gh-cli" : "github-app";
  const reviewLanguage: ReviewLanguageSetting =
    raw.reviewLanguage === "en" || raw.reviewLanguage === "ru" ? raw.reviewLanguage : "auto";
  const triggerPatterns = parseLines(raw.triggerPatterns);
  const { owners, includeRepos, ignoreRepos } = parseRepositoriesSetting(raw.repositories);

  const githubApp = stored?.githubApp;
  const modelConfig = stored?.modelConfig;

  return {
    authMode,
    appId: (githubApp?.appId ?? "").trim(),
    installationId: "",
    privateKeyPath: (githubApp?.privateKeyPath ?? "").trim(),
    privateKeyPem: "",
    botLogin: (githubApp?.slug ?? "").trim().replace(/^@/, "").replace(/\[bot\]$/i, ""),
    pollingEnabled: Boolean(raw.pollingEnabled),
    pollIntervalMinutes: clampInt(raw.pollIntervalMinutes, 1, 60, DEFAULT_POLL_INTERVAL_MINUTES),
    owners,
    includeRepos,
    ignoreRepos,
    allowedAuthors: parseHandles(raw.allowedAuthors),
    triggerPatterns:
      triggerPatterns.length > 0 ? triggerPatterns : parseLines(DEFAULT_TRIGGER_PATTERNS),
    reviewOnOpen: Boolean(raw.reviewOnOpen),
    personaPreset: parsePersonaPreset(raw.personaPreset),
    customPersonaPrompt: raw.customPersonaPrompt.trim(),
    reviewLanguage,
    reviewContextMode: raw.reviewContextMode === "diff-only" ? "diff-only" : "local-checkout",
    projectId: null,
    providerId: modelConfig?.providerId?.trim() || null,
    model: modelConfig?.model?.trim() || null,
    reasoningLevel: modelConfig?.reasoningLevel?.trim() || null,
    castframePath: raw.castframePath.trim() || null,
    maxConcurrency: DEFAULT_MAX_CONCURRENCY,
    reviewTimeoutSeconds: DEFAULT_REVIEW_TIMEOUT_SECONDS,
    maxDiffBytes: DEFAULT_MAX_DIFF_BYTES,
    autoArchiveThreads: true,
  };
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function validateConfigForPolling(config: ResolvedConfig): string[] {
  const issues: string[] = [];
  if (config.authMode === "github-app") {
    if (!config.appId || (!config.privateKeyPath && !config.privateKeyPem)) {
      issues.push("Connect a GitHub App or switch authentication mode to gh CLI");
    }
  }
  if (config.owners.length === 0 && config.includeRepos.length === 0) {
    issues.push("Configure at least one owner or owner/repo in Repositories");
  }
  if (config.allowedAuthors.length === 0) {
    issues.push(
      "allowedAuthors is empty (fail-closed: add at least one GitHub username to enable polling)",
    );
  }
  return issues;
}
