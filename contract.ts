import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const pluginSettingsSchema = z.object({
  authMode: z.enum(["github-app", "gh-cli"]),
  pollingEnabled: z.boolean(),
  pollIntervalMinutes: z.number().int().min(1).max(60),
  repositories: z.string(),
  allowedAuthors: z.string(),
  reviewOnOpen: z.boolean(),
  triggerPatterns: z.string(),
  personaPreset: z.enum(["shogun-samurai", "calm-sensei", "neutral-engineer", "custom"]),
  customPersonaPrompt: z.string().max(4096),
  reviewLanguage: z.enum(["auto", "en", "ru"]),
  reviewContextMode: z.enum(["local-checkout", "diff-only"]),
  castframePath: z.string(),
});

export const settingsPanelStateSchema = z.object({
  pluginId: z.string(),
  authMode: z.enum(["github-app", "gh-cli"]),
  settings: pluginSettingsSchema,
  githubApp: z.object({
    connected: z.boolean(),
    appId: z.string(),
    privateKeyPath: z.string(),
    slug: z.string(),
    installUrl: z.string(),
  }),
  modelConfig: z.object({
    providerId: z.string().nullable(),
    model: z.string().nullable(),
    reasoningLevel: z.string().nullable(),
  }),
  pollingEnabled: z.boolean(),
  pollingIssues: z.array(z.string()),
  activeReviews: z.number().int().nonnegative(),
});

export const authTestResultSchema = z.object({
  ok: z.boolean(),
  mode: z.enum(["github-app", "gh-cli"]),
  login: z.string().nullable(),
  detail: z.string(),
  installations: z.array(
    z.object({
      id: z.number(),
      account: z.string(),
      targetType: z.string(),
    }),
  ),
});

export const providerModelItemSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  isDefault: z.boolean(),
  defaultReasoningEffort: z.string(),
});

export type PluginSettingsDto = z.infer<typeof pluginSettingsSchema>;
export type SettingsPanelState = z.infer<typeof settingsPanelStateSchema>;
export type RpcAuthTestResult = z.infer<typeof authTestResultSchema>;
export type ProviderModelItem = z.infer<typeof providerModelItemSchema>;

export const STATE_CHANNEL = "state-changed";

export const rpcContract = defineRpcContract({
  getSettingsPanelState: {
    input: z.null(),
    output: settingsPanelStateSchema,
  },
  saveSettings: {
    input: pluginSettingsSchema.partial().strict(),
    output: settingsPanelStateSchema,
  },
  prepareAppSetup: {
    input: z
      .object({
        appName: z.string().max(64).optional(),
        org: z.string().max(64).optional(),
        origin: z.string().url(),
      })
      .strict(),
    output: z.object({
      actionUrl: z.string(),
      manifestJson: z.string(),
      redirectUrl: z.string(),
    }),
  },
  saveManualApp: {
    input: z
      .object({
        appId: z.string().optional(),
        privateKeyPath: z.string().optional(),
        disconnect: z.boolean().optional(),
      })
      .strict(),
    output: settingsPanelStateSchema,
  },
  testAuth: {
    input: z.null(),
    output: authTestResultSchema,
  },
  listProviderModels: {
    input: z.object({ providerId: z.string().min(1) }).strict(),
    output: z.object({
      models: z.array(providerModelItemSchema),
      error: z.string().nullable(),
    }),
  },
  saveModelConfig: {
    input: z
      .object({
        providerId: z.string().nullable(),
        model: z.string().nullable(),
        reasoningLevel: z.string().nullable(),
      })
      .strict(),
    output: settingsPanelStateSchema,
  },
});
