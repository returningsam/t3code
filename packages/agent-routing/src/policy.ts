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

const topTier = (effort: string): ReadonlyArray<AgentRoutingCandidate> => [
  { provider: "claudeAgent", model: "claude-opus-5-5", effort },
  { provider: "claudeAgent", model: "claude-fable-5-2", effort },
  { provider: "antigravityCli", model: "gemini-4-neon", effort },
  { provider: "antigravityCli", model: "auto", effort },
  { provider: "antigravityCli", model: "fable-5.2", effort },
  { provider: "antigravityCli", model: "opus-5.5", effort },
];

const sonnet = (effort: string) => ({
  provider: "claudeAgent",
  model: "claude-sonnet-5-5",
  effort,
});
const flash = (effort: string) => ({ provider: "antigravityCli", model: "hydrogen-l-tf", effort });

export const DEFAULT_AGENT_ROUTING_POLICY: AgentRoutingPolicy = {
  floors: { hardFloorPercent: 15, stickyFloorPercent: 30, gapPoints: 25, tiePoints: 15 },
  roles: {
    "implementer-medium": { followCaller: true, candidates: [sonnet("high"), flash("high")] },
    "implementer-high": { followCaller: true, candidates: topTier("high") },
    "implementer-xhigh": { followCaller: true, candidates: topTier("xhigh") },
    "reviewer-core": { followCaller: true, candidates: [sonnet("high"), flash("high")] },
    "reviewer-risk": { followCaller: true, candidates: topTier("xhigh") },
    "reviewer-conventions": {
      followCaller: false,
      candidates: [flash("medium"), sonnet("medium")],
    },
    shots: { followCaller: false, candidates: [flash("high"), sonnet("high")] },
    question: { followCaller: true, candidates: [sonnet("medium"), flash("medium")] },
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
