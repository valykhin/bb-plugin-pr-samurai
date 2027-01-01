import { z } from "zod";
import type { PluginSettingDescriptor, PluginSettingsValues } from "@get-bb/plugin-sdk";
import { PLUGIN_IDENTITY } from "./identity.ts";
import type { AuthMode, PersonaPreset, ReviewLanguageSetting } from "./types.ts";

export const DEFAULT_TRIGGER_PATTERNS = `@${PLUGIN_IDENTITY.defaultHandle}\n@bot`;
export const DEFAULT_POLL_INTERVAL_MINUTES = 2;
export const DEFAULT_MAX_CONCURRENCY = 2;
export const DEFAULT_REVIEW_TIMEOUT_SECONDS = 300;
export const DEFAULT_MAX_DIFF_BYTES = 180_000;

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

export const SETTINGS_DESCRIPTORS = {
  authMode: {
    type: "select",
    label: "GitHub authentication mode",
    description:
      "GitHub App (recommended: 1-click setup below, real APPROVE / REQUEST_CHANGES statuses) or local gh CLI fallback (COMMENT only).",
    options: ["github-app", "gh-cli"],
    experimental_optionLabels: {
      "github-app": "GitHub App (recommended)",
      "gh-cli": "gh CLI fallback (COMMENT only)",
    },
    default: "github-app",
  },
  pollingEnabled: {
    type: "boolean",
    label: "Enable automatic PR polling",
    description:
      "Automatically watch open PRs in the configured repositories (stays fail-closed until GitHub auth, repositories, and allowedAuthors are set).",
    default: true,
  },
  pollIntervalMinutes: {
    type: "number",
    label: "Poll interval (minutes)",
    description: "How often to check open PRs for new triggers (1–60 minutes).",
    experimental_schema: z.number().int().min(1).max(60),
    default: DEFAULT_POLL_INTERVAL_MINUTES,
  },
  repositories: {
    type: "string",
    label: "Repositories / owners to watch",
    description:
      "One per line or comma-separated: owner (all repos), owner/repo (specific repo), or -owner/repo (exclude).",
    experimental_multiline: true,
    default: "",
  },
  allowedAuthors: {
    type: "string",
    label: "Allowed GitHub authors (fail-closed)",
    description:
      "REQUIRED for polling: GitHub usernames permitted to trigger reviews. Polling stays blocked while empty so strangers on public repos cannot burn quota.",
    experimental_multiline: true,
    default: "",
  },
  reviewOnOpen: {
    type: "boolean",
    label: "Auto-review newly opened PRs",
    description:
      "Automatically review non-draft PRs by allowedAuthors once per new HEAD commit even without an @mention.",
    default: false,
  },
  triggerPatterns: {
    type: "string",
    label: "Trigger patterns",
    description:
      "One per line. Supports @pr-samurai, @bot (resolved bot handle), custom phrases (case-insensitive), or /regex/flags.",
    experimental_multiline: true,
    default: DEFAULT_TRIGGER_PATTERNS,
  },
  personaPreset: {
    type: "select",
    label: "Reviewer persona",
    description: "Voice style while keeping the evidence-based Bushido review code.",
    options: ["shogun-samurai", "calm-sensei", "neutral-engineer", "custom"],
    experimental_optionLabels: {
      "shogun-samurai": "Shogun Samurai (default)",
      "calm-sensei": "Calm Sensei",
      "neutral-engineer": "Neutral Engineer",
      custom: "Custom (use prompt below)",
    },
    default: "shogun-samurai",
  },
  customPersonaPrompt: {
    type: "string",
    label: "Custom style instructions (optional)",
    description:
      "Extra style instructions appended to the preset (or replacing it when persona is 'custom').",
    experimental_multiline: true,
    experimental_schema: z
      .string()
      .max(4096, "Custom style instructions must be at most 4096 characters"),
    default: "",
  },
  reviewLanguage: {
    type: "select",
    label: "Review language",
    description: "'auto' replies in the language of the triggering comment or PR.",
    options: ["auto", "en", "ru"],
    experimental_optionLabels: {
      auto: "Auto (match author's language)",
      en: "English",
      ru: "Russian",
    },
    default: "auto",
  },
  castframePath: {
    type: "string",
    label: "Castframe version (optional)",
    description:
      "Optional Castframe review rules fetched read-only from GitHub (e.g. v0.58.0, main, or owner/repo@v0.58.0). Local checkout paths also work.",
    default: "",
  },
} as const satisfies Record<string, PluginSettingDescriptor>;

export type RawPluginSettings = PluginSettingsValues<typeof SETTINGS_DESCRIPTORS>;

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
      issues.push("Connect a GitHub App (via Settings UI or `bb pr-samurai setup-app`) or switch authMode to gh-cli");
    }
  }
  if (config.owners.length === 0 && config.includeRepos.length === 0) {
    issues.push("Configure at least one owner or owner/repo in repositories");
  }
  if (config.allowedAuthors.length === 0) {
    issues.push(
      "allowedAuthors is empty (fail-closed: configure at least one GitHub username to enable polling)",
    );
  }
  return issues;
}
