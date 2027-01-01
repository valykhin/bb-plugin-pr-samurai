import { z } from "zod";
import type { PluginSettingDescriptor, PluginSettingsValues } from "@get-bb/plugin-sdk";
import { PLUGIN_IDENTITY } from "./identity.ts";
import type { AuthMode, PersonaPreset, ReviewLanguageSetting } from "./types.ts";

export const DEFAULT_TRIGGER_PATTERNS = `@${PLUGIN_IDENTITY.defaultHandle}\n@bot`;

export const SETTINGS_DESCRIPTORS = {
  authMode: {
    type: "select",
    label: "GitHub authentication mode",
    description:
      "Use a GitHub App (recommended: real APPROVE / REQUEST_CHANGES statuses, no webhooks) or fall back to local gh CLI (posts COMMENT).",
    options: ["github-app", "gh-cli"],
    experimental_optionLabels: {
      "github-app": "GitHub App (recommended)",
      "gh-cli": "gh CLI fallback (COMMENT only)",
    },
    default: "github-app",
  },
  appId: {
    type: "string",
    label: "GitHub App ID",
    description: "Numeric App ID from your GitHub App settings page.",
    default: "",
  },
  installationId: {
    type: "string",
    label: "GitHub App installation ID (optional)",
    description:
      "Leave empty to auto-discover installations for each polled owner/repo.",
    default: "",
  },
  privateKeyPath: {
    type: "string",
    label: "GitHub App private key (.pem) path",
    description:
      "Local filesystem path to the downloaded .pem private key (supports ~). Keep the key outside git repositories.",
    default: "",
  },
  privateKeyPem: {
    type: "string",
    label: "GitHub App private key PEM (secret alternative)",
    description:
      "Optional alternative to privateKeyPath: stored in bb's 0600 secrets directory, never in the database or frontend.",
    secret: true,
  },
  botLogin: {
    type: "string",
    label: "Bot login / mention handle (optional)",
    description:
      "Optional handle without @ or [bot] (e.g. pr-samurai). Auto-discovered from GitHub App slug or gh CLI user when empty.",
    default: "",
  },
  pollingEnabled: {
    type: "boolean",
    label: "Enable scheduled PR polling",
    description:
      "Poll open PRs on the configured interval. Keep disabled until credentials and allowedAuthors are configured.",
    default: false,
  },
  pollIntervalMinutes: {
    type: "number",
    label: "Poll interval (minutes)",
    description: "Minimum minutes between scheduled poll passes (1–60).",
    experimental_schema: z.number().int().min(1).max(60),
    default: 2,
  },
  owners: {
    type: "string",
    label: "GitHub owners / organizations to poll",
    description:
      "Comma- or newline-separated GitHub usernames or organizations whose repositories should be polled.",
    experimental_multiline: true,
    default: "",
  },
  includeRepos: {
    type: "string",
    label: "Include repositories (optional allowlist)",
    description:
      "Optional comma- or newline-separated owner/repo entries. When non-empty, only these repositories are polled.",
    experimental_multiline: true,
    default: "",
  },
  ignoreRepos: {
    type: "string",
    label: "Ignore repositories (optional denylist)",
    description:
      "Optional comma- or newline-separated owner/repo entries to exclude from polling.",
    experimental_multiline: true,
    default: "",
  },
  allowedAuthors: {
    type: "string",
    label: "Allowed GitHub authors (fail-closed)",
    description:
      "REQUIRED for polling: comma- or newline-separated GitHub usernames permitted to trigger reviews. When empty, scheduled polling refuses to run reviews so external users cannot burn quota.",
    experimental_multiline: true,
    default: "",
  },
  triggerPatterns: {
    type: "string",
    label: "Trigger patterns",
    description:
      "One pattern per line. Supports @pr-samurai, @bot (resolved bot handle), custom @aliases, plain text (case-insensitive), or /regex/flags.",
    experimental_multiline: true,
    default: DEFAULT_TRIGGER_PATTERNS,
  },
  reviewOnOpen: {
    type: "boolean",
    label: "Auto-review newly opened PRs",
    description:
      "When enabled, non-draft open PRs authored by allowedAuthors are reviewed once per new head SHA even without an explicit comment trigger.",
    default: false,
  },
  personaPreset: {
    type: "select",
    label: "Reviewer persona preset",
    description:
      "Choose PR Samurai's voice while preserving the Bushido evidence-based review code.",
    options: ["shogun-samurai", "calm-sensei", "neutral-engineer", "custom"],
    experimental_optionLabels: {
      "shogun-samurai": "Shogun Samurai (default — noble gatekeeper of main)",
      "calm-sensei": "Calm Sensei (restrained senior mentor)",
      "neutral-engineer": "Neutral Engineer (plain staff-engineer prose)",
      custom: "Custom (use Custom persona prompt)",
    },
    default: "shogun-samurai",
  },
  customPersonaPrompt: {
    type: "string",
    label: "Custom persona prompt (optional)",
    description:
      "Additional communication-style instructions appended to the selected preset (or replacing the preset voice when personaPreset is 'custom').",
    experimental_multiline: true,
    experimental_schema: z
      .string()
      .max(4096, "Custom persona prompt must be at most 4096 characters"),
    default: "",
  },
  reviewLanguage: {
    type: "select",
    label: "Review language",
    description:
      "Language for review replies and findings. 'auto' matches the language of the author's comment or PR description.",
    options: ["auto", "en", "ru"],
    experimental_optionLabels: {
      auto: "Auto (match author's language)",
      en: "English",
      ru: "Russian",
    },
    default: "auto",
  },
  projectId: {
    type: "project",
    label: "BB project for reviewer threads",
    description:
      "BB project where isolated hidden reviewer threads are spawned. Defaults to bb's Personal project when available, or the first project.",
  },
  providerId: {
    type: "string",
    label: "BB agent provider (optional)",
    description:
      "Optional provider ID for spawned review threads (e.g. claude-code, codex, antigravity-plus). Empty uses the project default.",
    default: "",
  },
  model: {
    type: "string",
    label: "Model override (optional)",
    description: "Optional model ID for spawned review threads.",
    default: "",
  },
  reasoningLevel: {
    type: "string",
    label: "Reasoning level (optional)",
    description: "Optional reasoning level for spawned review threads (e.g. medium, high).",
    default: "",
  },
  castframePath: {
    type: "string",
    label: "Castframe kit version or path (optional)",
    description:
      "Optional Castframe review rules source: a version/ref fetched read-only from GitHub (e.g. v0.58.0, main, owner/repo@v0.58.0, or https://github.com/owner/repo/tree/v0.58.0) OR a local checkout path.",
    default: "",
  },
  maxConcurrency: {
    type: "number",
    label: "Max concurrent reviews",
    description: "Maximum simultaneous BB reviewer threads (1–8).",
    experimental_schema: z.number().int().min(1).max(8),
    default: 2,
  },
  reviewTimeoutSeconds: {
    type: "number",
    label: "Review timeout (seconds)",
    description: "Maximum wait time for a reviewer thread to finish (30–1800).",
    experimental_schema: z.number().int().min(30).max(1800),
    default: 300,
  },
  maxDiffBytes: {
    type: "number",
    label: "Max diff payload (bytes)",
    description:
      "Upper bound on diff text passed to the reviewer prompt (16384–500000). Files beyond the cap are noted in Coverage.",
    experimental_schema: z.number().int().min(16384).max(500000),
    default: 120000,
  },
  autoArchiveThreads: {
    type: "boolean",
    label: "Auto-archive reviewer threads",
    description:
      "Archive and stop each hidden reviewer thread immediately after posting the review.",
    default: true,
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

export function resolveConfig(raw: RawPluginSettings): ResolvedConfig {
  const authMode: AuthMode = raw.authMode === "gh-cli" ? "gh-cli" : "github-app";
  const reviewLanguage: ReviewLanguageSetting =
    raw.reviewLanguage === "en" || raw.reviewLanguage === "ru" ? raw.reviewLanguage : "auto";
  const triggerPatterns = parseLines(raw.triggerPatterns);

  return {
    authMode,
    appId: raw.appId.trim(),
    installationId: raw.installationId.trim(),
    privateKeyPath: raw.privateKeyPath.trim(),
    privateKeyPem: (raw.privateKeyPem ?? "").trim(),
    botLogin: raw.botLogin.trim().replace(/^@/, "").replace(/\[bot\]$/i, ""),
    pollingEnabled: Boolean(raw.pollingEnabled),
    pollIntervalMinutes: clampInt(raw.pollIntervalMinutes, 1, 60, 2),
    owners: parseList(raw.owners),
    includeRepos: parseList(raw.includeRepos).map((r) => r.toLowerCase()),
    ignoreRepos: parseList(raw.ignoreRepos).map((r) => r.toLowerCase()),
    allowedAuthors: parseHandles(raw.allowedAuthors),
    triggerPatterns:
      triggerPatterns.length > 0 ? triggerPatterns : parseLines(DEFAULT_TRIGGER_PATTERNS),
    reviewOnOpen: Boolean(raw.reviewOnOpen),
    personaPreset: parsePersonaPreset(raw.personaPreset),
    customPersonaPrompt: raw.customPersonaPrompt.trim(),
    reviewLanguage,
    projectId: raw.projectId?.trim() || null,
    providerId: raw.providerId.trim() || null,
    model: raw.model.trim() || null,
    reasoningLevel: raw.reasoningLevel.trim() || null,
    castframePath: raw.castframePath.trim() || null,
    maxConcurrency: clampInt(raw.maxConcurrency, 1, 8, 2),
    reviewTimeoutSeconds: clampInt(raw.reviewTimeoutSeconds, 30, 1800, 300),
    maxDiffBytes: clampInt(raw.maxDiffBytes, 16384, 500000, 120000),
    autoArchiveThreads: Boolean(raw.autoArchiveThreads),
  };
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function validateConfigForPolling(config: ResolvedConfig): string[] {
  const issues: string[] = [];
  if (config.authMode === "github-app") {
    if (!config.appId) issues.push("appId is required for github-app authMode");
    if (!config.privateKeyPath && !config.privateKeyPem) {
      issues.push("privateKeyPath or privateKeyPem is required for github-app authMode");
    }
  }
  if (config.owners.length === 0 && config.includeRepos.length === 0) {
    issues.push("Configure at least one entry in owners or includeRepos");
  }
  if (config.allowedAuthors.length === 0) {
    issues.push(
      "allowedAuthors is empty (fail-closed: configure at least one GitHub username to enable polling)",
    );
  }
  return issues;
}
