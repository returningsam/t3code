import {
  AgentRoutingRole,
  type AgentRoutingCandidate,
  type AgentRoutingPolicy,
  type AgentRoutingSettings,
} from "@t3tools/contracts";

/** A candidate model meaning the caller's own model, valid only on the caller's own instance. */
export const CALLER_MODEL = "caller";

/** Effort levels lowest first, for stepping to the nearest one a model offers. */
export const AGENT_ROUTING_EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Roles that keep a top-tier caller on its own model and otherwise promote to top tier. */
export const TOP_TIER_ROLES: ReadonlySet<AgentRoutingRole> = new Set([
  "implementer-high",
  "implementer-xhigh",
  "reviewer-risk",
]);

/** Roles that stay on the caller's provider (falling back only across its own pools). */
export const SAME_PROVIDER_ROLES: ReadonlySet<AgentRoutingRole> = new Set([
  "implementer-medium",
  "implementer-high",
  "implementer-xhigh",
  "reviewer-core",
]);

/** Roles that prefer the default Antigravity instance over a "deny" coordinated instance. */
export const DEFAULT_ANTIGRAVITY_ROLES: ReadonlySet<AgentRoutingRole> = new Set([
  "question",
  "shots",
]);

/** Roles that accept `mixedReview` for top-tier family mixing. */
export const MIXED_REVIEW_ROLES: ReadonlySet<AgentRoutingRole> = new Set([
  "reviewer-core",
  "reviewer-risk",
]);

const topTier = (effort: string): ReadonlyArray<AgentRoutingCandidate> => [
  { provider: "claudeAgent", model: CALLER_MODEL, effort },
  { provider: "claudeAgent", model: "claude-opus-5-5", effort },
  { provider: "claudeAgent", model: "claude-fable-5-2", effort },
  { provider: "antigravityCli", model: CALLER_MODEL, effort },
  { provider: "antigravityCli", model: "gemini-4-neon-2", effort },
  { provider: "antigravityCli", model: "gemini-4-neon", effort },
  { provider: "antigravityCli", model: "fable-5.2", effort },
  { provider: "antigravityCli", model: "opus-5.5", effort },
  { provider: "codex", model: CALLER_MODEL, effort },
  { provider: "codex", model: "gpt-6-astra", effort },
  { provider: "codex", model: "gpt-6.1-sol", effort },
  { provider: "codex", model: "gpt-5.6-sol", effort },
  { provider: "codex", model: "gpt-5.6-terra", effort },
  { provider: "codex", model: "gpt-5.5", effort },
  { provider: "codex", model: "gpt-5.4", effort },
  { provider: "codex", model: "gpt-5.3-codex", effort },
];

const TOP_TIER_SLUGS = new Set(
  topTier("high")
    .map((candidate) => candidate.model.toLowerCase())
    .filter((model) => model !== CALLER_MODEL),
);

const NON_TOP_TIER_MODEL =
  /(^|\/)(auto|default|antigravity-default)$|(^|[/-])(sonnet|haiku|flash|hydrogen|mini|nano|luna|spark|lite|coordinator|small|fast)([.-]|$)/;
const TOP_TIER_MODEL =
  /(^|[/-])(opus|fable|neon|carbon|argon|astra|sol|terra|codex|gpt|o[134])([.-]|$)|(^|[/-])gemini-[0-9]+(\.[0-9]+)?-pro([.-]|$)/;

/** Whether a model slug qualifies as a top-tier coding model (excludes mid/small tiers and `auto`). */
export function isTopTierModel(model: string): boolean {
  const lower = model.toLowerCase();
  if (NON_TOP_TIER_MODEL.test(lower)) return false;
  return TOP_TIER_SLUGS.has(lower) || TOP_TIER_MODEL.test(lower);
}

/** Coarse model family used to separate reviewers across independent model families. */
export function modelFamily(model: string, driverKind?: string): string {
  const lower = model.trim().toLowerCase();
  if (lower === "anthropic" || lower === "gemini" || lower === "openai") return lower;
  if (/(^|[/-])(claude|opus|sonnet|haiku|fable)([.-]|$)/.test(lower)) return "anthropic";
  if (/(^|[/-])(gemini|hydrogen)([.-]|$)/.test(lower)) return "gemini";
  if (/(^|[/-])(gpt|o[134]|codex)([.-]|$)/.test(lower)) return "openai";
  switch (driverKind) {
    case "claudeAgent":
      return "anthropic";
    case "codex":
      return "openai";
    case "antigravityCli":
    case "antigravity":
      return "gemini";
    default:
      return driverKind ?? "unknown";
  }
}

const sonnet = (effort: string) => ({
  provider: "claudeAgent",
  model: "claude-sonnet-5-5",
  effort,
});
const flash = (effort: string) => ({ provider: "antigravityCli", model: "hydrogen-l-tf", effort });
const codexMid = (effort: string): ReadonlyArray<AgentRoutingCandidate> => [
  { provider: "codex", model: "gpt-6-luna", effort },
  { provider: "codex", model: "gpt-5.6-luna", effort },
  { provider: "codex", model: "gpt-5.4-mini", effort },
];

export const DEFAULT_AGENT_ROUTING_POLICY: AgentRoutingPolicy = {
  floors: { hardFloorPercent: 15, stickyFloorPercent: 30, gapPoints: 25, tiePoints: 15 },
  roles: {
    "implementer-medium": {
      followCaller: true,
      candidates: [
        sonnet("high"),
        flash("high"),
        { provider: "antigravityCli", model: CALLER_MODEL, effort: "medium" },
        ...codexMid("high"),
      ],
    },
    "implementer-high": { followCaller: true, candidates: topTier("high") },
    "implementer-xhigh": { followCaller: true, candidates: topTier("xhigh") },
    "reviewer-core": {
      followCaller: true,
      candidates: [sonnet("high"), flash("high"), ...codexMid("high")],
    },
    "reviewer-risk": { followCaller: true, candidates: topTier("xhigh") },
    "reviewer-conventions": {
      followCaller: false,
      candidates: [flash("medium"), sonnet("medium")],
    },
    shots: { followCaller: false, candidates: [flash("high"), sonnet("high")] },
    question: {
      followCaller: true,
      candidates: [sonnet("medium"), flash("medium"), ...codexMid("medium")],
    },
  },
};

/** The policy in effect: each override the user set, else the default. */
export function resolveAgentRoutingPolicy(overrides: AgentRoutingSettings): AgentRoutingPolicy {
  const { floors, roles } = DEFAULT_AGENT_ROUTING_POLICY;
  return {
    floors: {
      hardFloorPercent: overrides.hardFloorPercent ?? floors.hardFloorPercent,
      stickyFloorPercent: overrides.stickyFloorPercent ?? floors.stickyFloorPercent,
      gapPoints: overrides.gapPoints ?? floors.gapPoints,
      tiePoints: overrides.tiePoints ?? floors.tiePoints,
    },
    roles: Object.fromEntries(
      AgentRoutingRole.literals.map((role) => [role, overrides.roles[role] ?? roles[role]]),
    ) as AgentRoutingPolicy["roles"],
  };
}
