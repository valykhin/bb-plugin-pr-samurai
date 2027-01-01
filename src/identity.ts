/**
 * Centralized plugin identity constants.
 *
 * Keep all public-facing slug/brand strings here (plus package.json and skills/)
 * so renaming the plugin before publishing requires only a single localized edit.
 */
export const PLUGIN_IDENTITY = {
  /** Top-level `bb <cliName>` command name. */
  cliName: "pr-reviewer",
  /** Human-readable display name used in default persona & review markers. */
  displayName: "PR Reviewer",
  /** HTML comment marker prefix embedded in posted PR reviews for idempotency/audit. */
  markerPrefix: "bb-pr-reviewer",
  /** HTTP User-Agent header sent to the GitHub REST API. */
  userAgent: "bb-pr-reviewer/0.1.0",
} as const;
