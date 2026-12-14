/**
 * Antigravity CLI's server entry: driver factory, CLI command wrapper, and protocol helpers.
 *
 * @module provider-antigravity-cli/server
 */
export { ANTIGRAVITY_CLI_PROVIDER, withAntigravityCliCommands } from "./server/cliCommands.ts";
export { makeAntigravityCliDriver, type AntigravityCliDriverBaseEnv } from "./server/driver.ts";
export {
  AGY_DEFAULT_MODEL,
  AGY_EFFORT_OPTION,
  AGY_SIGNED_OUT_MESSAGE,
  isAgySignedOutOutput,
  resolveAgyEffort,
} from "./server/protocol.ts";
export { rewriteAgySkillMentions } from "./server/skills.ts";
