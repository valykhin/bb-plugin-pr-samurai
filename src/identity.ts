/**
 * Centralized plugin identity constants for PR Samurai.
 */
export const PLUGIN_IDENTITY = {
  /** Top-level `bb <cliName>` command name. */
  cliName: "pr-samurai",
  /** Human-readable display name. */
  displayName: "PR Samurai",
  /** Default @handle used in trigger patterns when mentioned in PR comments. */
  defaultHandle: "pr-samurai",
  /** HTML comment marker prefix embedded in posted PR reviews for idempotency/audit. */
  markerPrefix: "bb-pr-samurai",
  /** HTTP User-Agent header sent to the GitHub REST API. */
  userAgent: "bb-plugin-pr-samurai/0.1.0",
  /** Default public GitHub repository used when castframePath specifies a bare version/tag (e.g. v0.58.0). */
  defaultCastframeRepo: "valykhin/castframe",
} as const;
