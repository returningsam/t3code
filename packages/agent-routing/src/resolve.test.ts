import type { AgentRoutingRole } from "@t3tools/contracts/agentRouting";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_AGENT_ROUTING_POLICY, resolveAgentRoutingPolicy } from "./policy.ts";
import {
  resolveAgentRoute,
  type AgentRouteInput,
  type RoutingProvider,
  type RoutingUsageWindow,
} from "./resolve.ts";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const effort = (...values: ReadonlyArray<string>) => [{ id: "effort", values }];

const claudeModels = [
  { id: "claude-opus-5-5", options: effort("default", "low", "medium", "high", "xhigh", "max") },
  { id: "claude-sonnet-5-5", options: effort("default", "low", "medium", "high") },
  { id: "claude-fable-5-2", options: effort("default", "low", "medium", "high", "xhigh", "max") },
];
const agyModels = [
  { id: "hydrogen-l-tf", options: effort("low", "medium", "high", "xhigh") },
  { id: "gemini-4-neon-2", options: effort("low", "medium", "high", "xhigh") },
  { id: "gemini-4-neon", options: effort("medium", "high") },
  { id: "auto" },
  { id: "fable-5.2", options: effort("low", "medium", "high", "max") },
  { id: "opus-5.5", options: effort("low", "medium", "high", "max") },
];
const codexModels = [
  {
    id: "gpt-6-astra",
    options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh"] }],
  },
  {
    id: "gpt-6.1-sol",
    options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh"] }],
  },
  {
    id: "gpt-5.4",
    options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh"] }],
  },
  { id: "gpt-6-luna", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"] }] },
];

const claude = (
  usage?: { session?: number; weekly?: number; fable?: number },
  extra: ReadonlyArray<RoutingUsageWindow> = [],
): RoutingProvider => ({
  providerInstanceId: "claudeAgent",
  driverKind: "claudeAgent",
  eligible: true,
  models: claudeModels,
  ...(usage === undefined
    ? {}
    : {
        usage: {
          windows: [
            {
              id: "five_hour",
              label: "Session",
              kind: "session",
              leftPercent: usage.session ?? 90,
              windowDurationMins: 300,
            },
            {
              id: "seven_day",
              label: "Weekly",
              kind: "weekly",
              leftPercent: usage.weekly ?? 90,
              windowDurationMins: 10080,
            },
            ...(usage.fable === undefined
              ? []
              : [
                  {
                    label: "Weekly · Fable",
                    kind: "weekly" as const,
                    leftPercent: usage.fable,
                    windowDurationMins: 10080,
                  },
                ]),
            ...extra,
          ],
        },
      }),
});

const agy = (
  usage?: { flash?: number; teamfood?: number; proNext?: number; thirdParty?: number },
  instance: Partial<RoutingProvider> = {},
  extra: ReadonlyArray<RoutingUsageWindow> = [],
): RoutingProvider => {
  const pool = (label: string, leftPercent: number | undefined, modelIds: ReadonlyArray<string>) =>
    leftPercent === undefined
      ? []
      : [
          {
            id: label,
            label,
            kind: "session" as const,
            leftPercent,
            windowDurationMins: 1200,
            modelIds,
          },
        ];
  return {
    providerInstanceId: "antigravityCli",
    driverKind: "antigravityCli",
    eligible: true,
    models: agyModels,
    ...(usage === undefined
      ? {}
      : {
          usage: {
            windows: [
              ...pool("Gemini Flash", usage.flash, ["hydrogen-l-tf"]),
              ...pool("Gemini Teamfood Models", usage.teamfood, [
                "gemini-4-neon",
                "gemini-4-neon-2",
              ]),
              ...pool("Gemini Pro Next", usage.proNext, ["auto"]),
              ...pool("Third-Party Models", usage.thirdParty, ["fable-5.2", "opus-5.5"]),
              ...extra,
            ],
          },
        }),
    ...instance,
  };
};

const codex = (
  usage?: { session?: number; weekly?: number },
  instance: Partial<RoutingProvider> = {},
): RoutingProvider => ({
  providerInstanceId: "codex",
  driverKind: "codex",
  eligible: true,
  models: codexModels,
  ...(usage === undefined
    ? {}
    : {
        usage: {
          windows: [
            ...(usage.session === undefined
              ? []
              : [
                  {
                    id: "primary",
                    label: "Session",
                    kind: "session" as const,
                    leftPercent: usage.session,
                    windowDurationMins: 300,
                  },
                ]),
            ...(usage.weekly === undefined
              ? []
              : [
                  {
                    id: "secondary",
                    label: "Weekly",
                    kind: "weekly" as const,
                    leftPercent: usage.weekly,
                    windowDurationMins: 10080,
                  },
                ]),
          ],
        },
      }),
  ...instance,
});

const onClaude = { providerInstanceId: "claudeAgent", model: "claude-opus-5-5" };
const onAgy = { providerInstanceId: "antigravityCli", model: "gemini-4-neon" };

function route(
  role: AgentRoutingRole,
  caller: AgentRouteInput["caller"],
  providers: ReadonlyArray<RoutingProvider>,
  policy = DEFAULT_AGENT_ROUTING_POLICY,
  mixedReview?: AgentRouteInput["mixedReview"],
  coordinatedDispatch = false,
) {
  const result = resolveAgentRoute({
    role,
    policy,
    providers,
    caller,
    now: NOW,
    mixedReview,
    coordinatedDispatch,
  });
  if (result.type === "no_route") {
    return {
      noRoute: result.candidates.map((c) => `${c.model} ${c.leftPercent}`),
      ...(result.scopedProvider === undefined ? {} : { scopedProvider: result.scopedProvider }),
    };
  }
  const { providerInstanceId, model, options } = result.chosen;
  return {
    pick: `${providerInstanceId}/${model}`,
    reason: result.reason,
    effort: options?.[0]?.value,
    ...(result.family === undefined ? {} : { family: result.family }),
    ...(result.mixed === undefined ? {} : { mixed: result.mixed }),
  };
}

describe("resolveAgentRoute", () => {
  it.each([
    // Eligibility and applicable windows.
    {
      name: "skips an ineligible instance",
      role: "implementer-high",
      caller: onClaude,
      providers: [{ ...claude(), eligible: false }, agy()],
      expected: { pick: "antigravityCli/gemini-4-neon-2", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "skips a model the instance does not advertise",
      role: "shots",
      caller: onClaude,
      providers: [
        claude(),
        { ...agy(), models: agyModels.filter((m) => m.id !== "hydrogen-l-tf") },
      ],
      expected: { pick: "claudeAgent/claude-sonnet-5-5", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "ignores Claude's weekly window for another model, by label too",
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ fable: 0 }), agy({ teamfood: 60 })],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "default", effort: "high" },
    },
    {
      name: "ignores Claude's weekly window for another model, by id",
      role: "implementer-high",
      caller: onClaude,
      providers: [
        claude({}, [
          { id: "seven_day_fable", label: "Weekly · Fable", kind: "weekly", leftPercent: 0 },
        ]),
        agy({ teamfood: 60 }),
      ],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "default", effort: "high" },
    },
    {
      name: "scopes a Weekly · <Model> label under any other id",
      role: "implementer-high",
      caller: onClaude,
      providers: [
        claude({}, [
          { id: "fable_weekly", label: "Weekly · Fable", kind: "weekly", leftPercent: 0 },
        ]),
        agy({ teamfood: 60 }),
      ],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "default", effort: "high" },
    },
    {
      name: "ignores an expired window and a window scoped to no model",
      role: "implementer-high",
      caller: onAgy,
      providers: [
        agy({ teamfood: 60 }, {}, [
          { label: "Expired", leftPercent: 0, resetsAt: "2026-12-15T11:00:00.000Z" },
          { label: "Unresolved", leftPercent: 0, modelIds: [] },
        ]),
      ],
      expected: { pick: "antigravityCli/gemini-4-neon", reason: "default", effort: "high" },
    },
    {
      name: "takes the lowest applicable window as headroom",
      role: "reviewer-risk",
      caller: onClaude,
      providers: [claude({ session: 20, weekly: 80 }), agy({ teamfood: 46 })],
      expected: { pick: "antigravityCli/gemini-4-neon-2", reason: "headroom_gap", effort: "xhigh" },
    },
    // Instance selection: a subagent keeps its caller's instance, deny or not, else the deny one.
    {
      name: "routes a driver kind to the caller's own non-deny instance",
      role: "question",
      caller: { providerInstanceId: "agy-work", model: "gemini-4-neon" },
      providers: [
        claude(),
        agy(),
        agy(undefined, { providerInstanceId: "agy-work" }),
        agy(undefined, { providerInstanceId: "agy-deny" }),
      ],
      expected: { pick: "agy-work/hydrogen-l-tf", reason: "no_usage_data", effort: "medium" },
    },
    {
      name: "keeps question on a deny caller's own instance",
      role: "question",
      caller: { providerInstanceId: "agy-deny", model: "gemini-4-neon" },
      providers: [claude(), agy(), agy(undefined, { providerInstanceId: "agy-deny" })],
      expected: { pick: "agy-deny/hydrogen-l-tf", reason: "no_usage_data", effort: "medium" },
    },
    {
      name: "keeps shots on a deny caller's own instance",
      role: "shots",
      caller: { providerInstanceId: "agy-deny", model: "gemini-4-neon" },
      providers: [claude(), agy(undefined, { providerInstanceId: "agy-deny" }), agy()],
      expected: { pick: "agy-deny/hydrogen-l-tf", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "routes shots to the deny instance from another provider",
      role: "shots",
      caller: onClaude,
      providers: [claude(), agy(undefined, { providerInstanceId: "agy-deny" }), agy()],
      expected: { pick: "agy-deny/hydrogen-l-tf", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "routes a driver kind to the first eligible instance when the default can't run",
      role: "shots",
      caller: onClaude,
      providers: [
        claude(),
        agy(undefined, { eligible: false }),
        agy(undefined, { providerInstanceId: "agy-work" }),
      ],
      expected: { pick: "agy-work/hydrogen-l-tf", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "keeps the caller's own Antigravity instance for subagent implementer-high",
      role: "implementer-high",
      caller: { providerInstanceId: "antigravityCli", model: "gemini-4-neon-2" },
      providers: [
        agy(),
        agy(undefined, {
          providerInstanceId: "antigravityCli_antigravity_cli_deny_and_continue",
          displayName: "Antigravity CLI (deny and continue)",
        }),
      ],
      expected: {
        pick: "antigravityCli/gemini-4-neon-2",
        reason: "no_usage_data",
        effort: "high",
      },
    },
    {
      name: "keeps a second deny Antigravity instance for subagent implementer-high",
      role: "implementer-high",
      caller: { providerInstanceId: "antigravityCli_deny_second", model: "gemini-4-neon-2" },
      providers: [
        agy(),
        agy(undefined, { providerInstanceId: "antigravityCli_deny_first" }),
        agy(undefined, { providerInstanceId: "antigravityCli_deny_second" }),
      ],
      expected: {
        pick: "antigravityCli_deny_second/gemini-4-neon-2",
        reason: "no_usage_data",
        effort: "high",
      },
    },
    {
      name: "prefers the deny Antigravity instance for cross-provider reviewer-risk",
      role: "reviewer-risk",
      caller: onClaude,
      providers: [
        claude({ weekly: 10 }),
        agy({ teamfood: 60 }),
        agy(
          { teamfood: 60 },
          {
            providerInstanceId: "agy-custom",
            displayName: "Antigravity CLI (Deny and continue)",
          },
        ),
      ],
      expected: { pick: "agy-custom/gemini-4-neon-2", reason: "hard_floor", effort: "xhigh" },
    },
    // Hard floor.
    {
      name: "excludes a model at exactly the hard floor on cross-provider roles",
      role: "reviewer-risk",
      caller: onClaude,
      providers: [claude({ weekly: 15 }), agy({ teamfood: 50 })],
      expected: { pick: "antigravityCli/gemini-4-neon-2", reason: "hard_floor", effort: "xhigh" },
    },
    {
      name: "keeps a model just above the hard floor",
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ weekly: 16 }), agy({ teamfood: 10, thirdParty: 10 })],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "default", effort: "high" },
    },
    {
      name: "finds no route when every candidate is at the floor",
      role: "reviewer-risk",
      caller: onClaude,
      providers: [claude({ weekly: 15 }), agy({ teamfood: 5, thirdParty: 15 })],
      expected: {
        noRoute: [
          "claude-opus-5-5 15",
          "claude-fable-5-2 15",
          "gemini-4-neon-2 5",
          "gemini-4-neon 5",
          "fable-5.2 15",
          "opus-5.5 15",
        ],
      },
    },
    // Missing and mixed usage.
    {
      name: "stays on the caller when no candidate reports usage",
      role: "implementer-high",
      caller: onAgy,
      providers: [claude(), agy()],
      expected: { pick: "antigravityCli/gemini-4-neon", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "prefers a known healthy candidate over an unknown default on cross-provider roles",
      role: "reviewer-risk",
      caller: onAgy,
      providers: [claude({ weekly: 50 }), agy()],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "headroom_gap", effort: "xhigh" },
    },
    {
      name: "prefers a known candidate above the floor over an unknown default on cross-provider roles",
      role: "reviewer-risk",
      caller: onAgy,
      providers: [claude({ weekly: 20 }), agy()],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "headroom_gap", effort: "xhigh" },
    },
    {
      name: "uses an unknown candidate when every known one is at the floor",
      role: "reviewer-risk",
      caller: onClaude,
      providers: [claude({ weekly: 10 }), agy()],
      expected: { pick: "antigravityCli/gemini-4-neon-2", reason: "hard_floor", effort: "xhigh" },
    },
    // Caller-model preservation and top-tier promotion.
    {
      name: "keeps a gemini-4-neon-2 caller on its own model at high and xhigh",
      role: "implementer-xhigh",
      caller: { providerInstanceId: "antigravityCli", model: "gemini-4-neon-2" },
      providers: [claude(), agy()],
      expected: {
        pick: "antigravityCli/gemini-4-neon-2",
        reason: "no_usage_data",
        effort: "xhigh",
      },
    },
    {
      name: "keeps a Codex top-tier caller on its own model",
      role: "implementer-high",
      caller: { providerInstanceId: "codex", model: "gpt-6.1-sol" },
      providers: [claude(), agy(), codex()],
      expected: { pick: "codex/gpt-6.1-sol", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "moves a Codex mid-tier caller up to the top Codex model for implementer-high",
      role: "implementer-high",
      caller: { providerInstanceId: "codex", model: "gpt-6-luna" },
      providers: [claude(), agy(), codex()],
      expected: { pick: "codex/gpt-6-astra", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "does not treat auto as top tier for implementer-high",
      role: "implementer-high",
      caller: { providerInstanceId: "antigravityCli", model: "auto" },
      providers: [claude(), agy()],
      expected: { pick: "antigravityCli/gemini-4-neon-2", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "keeps an unlisted future top-tier caller slug via caller entry",
      role: "implementer-high",
      caller: { providerInstanceId: "antigravityCli", model: "gemini-4-neon-3" },
      providers: [claude(), agy()],
      expected: {
        pick: "antigravityCli/gemini-4-neon-3",
        reason: "no_usage_data",
        effort: undefined,
      },
    },
    // Defaults.
    {
      name: "picks the highest headroom with no caller",
      role: "question",
      caller: null,
      providers: [claude({ weekly: 50 }), agy({ flash: 70 })],
      expected: { pick: "antigravityCli/hydrogen-l-tf", reason: "headroom_gap", effort: "medium" },
    },
    {
      name: "picks the highest headroom when the caller's provider is not listed",
      role: "question",
      caller: { providerInstanceId: "codex", model: "gpt-5.4" },
      providers: [claude({ weekly: 90 }), agy({ flash: 70 })],
      expected: { pick: "claudeAgent/claude-sonnet-5-5", reason: "headroom_gap", effort: "medium" },
    },
    {
      name: "moves a mid-tier caller up to the top model for a top-tier role",
      role: "implementer-high",
      caller: { providerInstanceId: "claudeAgent", model: "claude-sonnet-5-5" },
      providers: [claude(), agy()],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "keeps a top-tier caller on its own model",
      role: "implementer-high",
      caller: { providerInstanceId: "claudeAgent", model: "claude-fable-5-2" },
      providers: [claude(), agy()],
      expected: { pick: "claudeAgent/claude-fable-5-2", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "stays on an unhealthy default tied for the highest headroom",
      role: "implementer-high",
      caller: onAgy,
      providers: [claude({ weekly: 25 }), agy({ teamfood: 25, proNext: 10, thirdParty: 10 })],
      expected: { pick: "antigravityCli/gemini-4-neon", reason: "default", effort: "high" },
    },
    // Same-provider pinning (no cross-provider spill for implementers and 2-reviewer core).
    {
      name: "keeps implementer-high on caller's provider and model despite a 25+ point gap",
      role: "implementer-high",
      caller: { providerInstanceId: "antigravityCli", model: "gemini-4-neon-2" },
      providers: [claude({ weekly: 95 }), agy({ teamfood: 35, thirdParty: 90 })],
      expected: { pick: "antigravityCli/gemini-4-neon-2", reason: "default", effort: "high" },
    },
    {
      name: "keeps implementer-high on caller's provider when its usage is missing and another reports usage",
      role: "implementer-high",
      caller: onAgy,
      providers: [claude({ weekly: 90 }), agy()],
      expected: { pick: "antigravityCli/gemini-4-neon", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "does not spill implementer-high to another provider when all caller pools are at the floor",
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ weekly: 15 }), agy({ teamfood: 90 })],
      expected: {
        noRoute: ["claude-opus-5-5 15", "claude-fable-5-2 15"],
        scopedProvider: "claudeAgent",
      },
    },
    {
      name: "picks hydrogen-l-tf at high for implementer-medium on Antigravity when healthy",
      role: "implementer-medium",
      caller: { providerInstanceId: "antigravityCli", model: "gemini-4-neon-2" },
      providers: [claude({ weekly: 100 }), agy({ flash: 30, teamfood: 90 })],
      expected: { pick: "antigravityCli/hydrogen-l-tf", reason: "default", effort: "high" },
    },
    {
      name: "falls back to caller's model at medium when hydrogen-l-tf is under 30%",
      role: "implementer-medium",
      caller: { providerInstanceId: "antigravityCli", model: "gemini-4-neon-2" },
      providers: [claude({ weekly: 100 }), agy({ flash: 29, teamfood: 50 })],
      expected: {
        pick: "antigravityCli/gemini-4-neon-2",
        reason: "pool_fallback",
        effort: "medium",
      },
    },
    {
      name: "refuses implementer-medium instead of spilling to Claude when all Antigravity pools are at the floor",
      role: "implementer-medium",
      caller: { providerInstanceId: "antigravityCli", model: "gemini-4-neon-2" },
      providers: [claude({ weekly: 100 }), agy({ flash: 15, teamfood: 15 })],
      expected: {
        noRoute: ["hydrogen-l-tf 15", "gemini-4-neon-2 15"],
        scopedProvider: "antigravityCli",
      },
    },
    {
      name: "keeps 2-reviewer reviewer-core on caller's mid tier despite a headroom gap or sub-30% pool",
      role: "reviewer-core",
      caller: onAgy,
      providers: [claude({ weekly: 100 }), agy({ flash: 20 })],
      expected: { pick: "antigravityCli/hydrogen-l-tf", reason: "default", effort: "high" },
    },
    {
      name: "keeps Codex implementer-medium on Codex mid tier",
      role: "implementer-medium",
      caller: { providerInstanceId: "codex", model: "gpt-6-astra" },
      providers: [claude({ weekly: 100 }), agy({ flash: 100 }), codex({ weekly: 25 })],
      expected: { pick: "codex/gpt-6-luna", reason: "default", effort: "high" },
    },
    // Pool fallback.
    {
      name: "falls back to the best healthy pool on the caller's instance first",
      role: "implementer-high",
      caller: onAgy,
      providers: [claude({ weekly: 90 }), agy({ teamfood: 20, thirdParty: 60 })],
      expected: { pick: "antigravityCli/fable-5.2", reason: "pool_fallback", effort: "high" },
    },
    {
      name: "falls back to another Claude model when the caller's own weekly window is spent",
      role: "implementer-high",
      caller: { providerInstanceId: "claudeAgent", model: "claude-fable-5-2" },
      providers: [claude({ fable: 0 }), agy({ teamfood: 90 })],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "pool_fallback", effort: "high" },
    },
    {
      name: "leaves the instance on cross-provider roles when none of its pools is healthy",
      role: "reviewer-risk",
      caller: onAgy,
      providers: [claude({ weekly: 90 }), agy({ teamfood: 20, thirdParty: 10 })],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "headroom_gap", effort: "xhigh" },
    },
    // Sticky default and the gap (cross-provider roles).
    {
      name: "keeps a default at exactly the sticky floor",
      role: "reviewer-risk",
      caller: onClaude,
      providers: [claude({ weekly: 30 }), agy({ teamfood: 54 })],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "default", effort: "xhigh" },
    },
    {
      name: "leaves the default on a gap of exactly 25",
      role: "reviewer-risk",
      caller: onClaude,
      providers: [claude({ weekly: 40 }), agy({ teamfood: 65, thirdParty: 20 })],
      expected: { pick: "antigravityCli/gemini-4-neon-2", reason: "headroom_gap", effort: "xhigh" },
    },
    {
      name: "keeps the default on a gap of 24",
      role: "reviewer-risk",
      caller: onClaude,
      providers: [claude({ weekly: 40 }), agy({ teamfood: 64 })],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "default", effort: "xhigh" },
    },
    // Strict preference order for roles that don't follow the caller.
    {
      name: "keeps the first candidate at exactly the sticky floor, whatever the gap",
      role: "shots",
      caller: onClaude,
      providers: [claude({ weekly: 100, session: 100 }), agy({ flash: 30 })],
      expected: { pick: "antigravityCli/hydrogen-l-tf", reason: "default", effort: "high" },
    },
    {
      name: "moves to the next candidate under the sticky floor",
      role: "reviewer-conventions",
      caller: onAgy,
      providers: [claude({ weekly: 80 }), agy({ flash: 29 })],
      expected: { pick: "claudeAgent/claude-sonnet-5-5", reason: "headroom_gap", effort: "medium" },
    },
    {
      name: "reports the hard floor when the first candidate is under it",
      role: "shots",
      caller: onClaude,
      providers: [claude({ weekly: 80 }), agy({ flash: 15 })],
      expected: { pick: "claudeAgent/claude-sonnet-5-5", reason: "hard_floor", effort: "high" },
    },
    {
      name: "takes the highest above the floor when none is healthy",
      role: "shots",
      caller: onClaude,
      providers: [claude({ weekly: 25 }), agy({ flash: 20 })],
      expected: { pick: "claudeAgent/claude-sonnet-5-5", reason: "headroom_gap", effort: "high" },
    },
    // Short-window tie-breaker.
    {
      name: "prefers the shorter window within exactly tiePoints once the default is left",
      role: "question",
      caller: null,
      providers: [claude({ weekly: 65 }), agy({ flash: 50 })],
      expected: {
        pick: "antigravityCli/hydrogen-l-tf",
        reason: "short_window_tie",
        effort: "medium",
      },
    },
    {
      name: "breaks a tie between equally short windows by headroom",
      role: "implementer-high",
      caller: null,
      providers: [claude({ weekly: 80 }), agy({ teamfood: 65, proNext: 10, thirdParty: 79 })],
      expected: { pick: "antigravityCli/fable-5.2", reason: "short_window_tie", effort: "high" },
    },
    {
      name: "never counts a window of unknown length as longer",
      role: "question",
      caller: null,
      providers: [
        claude({}, [{ id: "monthly_spend", label: "Monthly", kind: "monthly", leftPercent: 65 }]),
        agy({ flash: 50 }),
      ],
      expected: { pick: "claudeAgent/claude-sonnet-5-5", reason: "headroom_gap", effort: "medium" },
    },
    {
      name: "takes the higher headroom past tiePoints",
      role: "question",
      caller: null,
      providers: [claude({ weekly: 66 }), agy({ flash: 50 })],
      expected: { pick: "claudeAgent/claude-sonnet-5-5", reason: "headroom_gap", effort: "medium" },
    },
    {
      name: "never leaves a healthy default for a shorter window",
      role: "question",
      caller: onClaude,
      providers: [claude({ weekly: 40 }), agy({ flash: 60 })],
      expected: { pick: "claudeAgent/claude-sonnet-5-5", reason: "default", effort: "medium" },
    },
    // Effort mapping.
    {
      name: "passes an advertised effort as is",
      role: "reviewer-risk",
      caller: onClaude,
      providers: [claude(), agy()],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "no_usage_data", effort: "xhigh" },
    },
    {
      name: "steps xhigh up to max when the model lacks xhigh",
      role: "reviewer-risk",
      caller: { providerInstanceId: "antigravityCli", model: "opus-5.5" },
      providers: [claude(), agy()],
      expected: { pick: "antigravityCli/opus-5.5", reason: "no_usage_data", effort: "max" },
    },
    {
      name: "steps xhigh down when the model has nothing above it",
      role: "reviewer-risk",
      caller: onAgy,
      providers: [claude(), agy()],
      expected: { pick: "antigravityCli/gemini-4-neon", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "omits options for a model without an effort option",
      role: "implementer-high",
      caller: onAgy,
      providers: [
        agy(undefined, {
          models: [{ id: "gemini-4-neon" }],
        }),
      ],
      expected: {
        pick: "antigravityCli/gemini-4-neon",
        reason: "no_usage_data",
        effort: undefined,
      },
    },
  ] as const)("$name", ({ role, caller, providers, expected }) => {
    expect(route(role, caller, providers)).toEqual(expected);
  });

  it("never puts Gemini Pro Next (auto) in any default role tier", () => {
    for (const rolePolicy of Object.values(DEFAULT_AGENT_ROUTING_POLICY.roles)) {
      expect(rolePolicy.candidates.some((candidate) => candidate.model === "auto")).toBe(false);
    }
  });

  it("never routes to Antigravity auto via implementer-medium caller fallback or stale saved overrides", () => {
    expect(
      route("implementer-medium", { providerInstanceId: "antigravityCli", model: "auto" }, [
        agy({ flash: 10, proNext: 100 }),
      ]),
    ).toEqual({ noRoute: ["hydrogen-l-tf 10"], scopedProvider: "antigravityCli" });

    const stalePolicy = {
      ...DEFAULT_AGENT_ROUTING_POLICY,
      roles: {
        ...DEFAULT_AGENT_ROUTING_POLICY.roles,
        "implementer-high": {
          followCaller: true,
          candidates: [
            { provider: "antigravityCli", model: "auto", effort: "high" },
            { provider: "antigravityCli", model: "gemini-4-neon-2", effort: "high" },
          ],
        },
      },
    };
    expect(
      route("implementer-high", onAgy, [agy({ teamfood: 20, proNext: 100 })], stalePolicy),
    ).toEqual({ pick: "antigravityCli/gemini-4-neon-2", reason: "default", effort: "high" });

    const cursorPolicy = {
      ...DEFAULT_AGENT_ROUTING_POLICY,
      roles: {
        ...DEFAULT_AGENT_ROUTING_POLICY.roles,
        shots: { followCaller: false, candidates: [{ provider: "cursor", model: "auto" }] },
      },
    };
    expect(
      route(
        "shots",
        null,
        [
          {
            providerInstanceId: "cursor",
            driverKind: "cursor",
            eligible: true,
            models: [{ id: "auto" }],
          },
        ],
        cursorPolicy,
      ),
    ).toEqual({ pick: "cursor/auto", reason: "no_usage_data", effort: undefined });
  });

  describe("coordinatedDispatch mode (new-thread dispatch)", () => {
    it("prefers the first eligible deny Antigravity instance by id or displayName and falls back to default", () => {
      const callerNeon = { providerInstanceId: "antigravityCli", model: "gemini-4-neon-2" };
      expect(
        route(
          "implementer-high",
          callerNeon,
          [
            agy(),
            agy(undefined, { providerInstanceId: "agy_deny_disabled", eligible: false }),
            agy(undefined, {
              providerInstanceId: "antigravityCli_antigravity_cli_deny_and_continue",
              displayName: "Antigravity CLI (deny and continue)",
            }),
            agy(undefined, { providerInstanceId: "agy_deny_second" }),
          ],
          DEFAULT_AGENT_ROUTING_POLICY,
          undefined,
          true,
        ),
      ).toEqual({
        pick: "antigravityCli_antigravity_cli_deny_and_continue/gemini-4-neon-2",
        reason: "no_usage_data",
        effort: "high",
      });

      expect(
        route(
          "implementer-high",
          onAgy,
          [
            agy(),
            agy(undefined, {
              providerInstanceId: "agy-custom",
              displayName: "Antigravity CLI (Deny and continue)",
            }),
          ],
          DEFAULT_AGENT_ROUTING_POLICY,
          undefined,
          true,
        ),
      ).toEqual({ pick: "agy-custom/gemini-4-neon", reason: "no_usage_data", effort: "high" });

      expect(
        route(
          "implementer-high",
          onAgy,
          [agy(), agy(undefined, { providerInstanceId: "agy_deny", eligible: false })],
          DEFAULT_AGENT_ROUTING_POLICY,
          undefined,
          true,
        ),
      ).toEqual({ pick: "antigravityCli/gemini-4-neon", reason: "no_usage_data", effort: "high" });

      // A new `question` or `shots` thread picks the deny instance too, with the same fallback.
      for (const role of ["question", "shots"] as const) {
        const routed = (deny: Partial<RoutingProvider>) =>
          route(
            role,
            onAgy,
            [
              agy(undefined, { autoModeEscalations: "ask" }),
              agy(undefined, { providerInstanceId: "agy_deny", ...deny }),
            ],
            DEFAULT_AGENT_ROUTING_POLICY,
            undefined,
            true,
          );
        expect(routed({})).toMatchObject({ pick: "agy_deny/hydrogen-l-tf" });
        expect(routed({ eligible: false })).toMatchObject({ pick: "antigravityCli/hydrogen-l-tf" });
      }
    });

    it("matches the deny instance by its escalation setting before its name", () => {
      expect(
        route(
          "implementer-high",
          onAgy,
          [
            agy(undefined, { autoModeEscalations: "ask" }),
            agy(undefined, { providerInstanceId: "agy_deny", autoModeEscalations: "ask" }),
            agy(undefined, { providerInstanceId: "agy_second", autoModeEscalations: "deny" }),
          ],
          DEFAULT_AGENT_ROUTING_POLICY,
          undefined,
          true,
        ),
      ).toEqual({ pick: "agy_second/gemini-4-neon", reason: "no_usage_data", effort: "high" });

      // An unconfigured default instance also resolves to "deny"; the separate one still wins.
      expect(
        route(
          "implementer-high",
          onAgy,
          [
            agy(undefined, { autoModeEscalations: "deny" }),
            agy(undefined, { providerInstanceId: "agy_second", autoModeEscalations: "deny" }),
          ],
          DEFAULT_AGENT_ROUTING_POLICY,
          undefined,
          true,
        ),
      ).toEqual({ pick: "agy_second/gemini-4-neon", reason: "no_usage_data", effort: "high" });
    });

    it("routes implementer-* across providers on headroom gap or hard floor, while keeping reviewer-core pinned", () => {
      const deny = agy(
        { teamfood: 90 },
        { providerInstanceId: "antigravityCli_antigravity_cli_deny_and_continue" },
      );
      expect(
        route(
          "implementer-high",
          onClaude,
          [claude({ weekly: 40 }), agy({ teamfood: 90 }), deny],
          DEFAULT_AGENT_ROUTING_POLICY,
          undefined,
          true,
        ),
      ).toEqual({
        pick: "antigravityCli_antigravity_cli_deny_and_continue/gemini-4-neon-2",
        reason: "headroom_gap",
        effort: "high",
      });

      expect(
        route(
          "reviewer-core",
          onClaude,
          [claude({ weekly: 10 }), agy({ flash: 90 }), deny],
          DEFAULT_AGENT_ROUTING_POLICY,
          undefined,
          true,
        ),
      ).toEqual({ noRoute: ["claude-sonnet-5-5 10"], scopedProvider: "claudeAgent" });
    });
  });

  it("never keeps a default at the hard floor when it is at or above the sticky floor", () => {
    const policy = {
      ...DEFAULT_AGENT_ROUTING_POLICY,
      floors: { ...DEFAULT_AGENT_ROUTING_POLICY.floors, hardFloorPercent: 30 },
    };
    expect(
      route("reviewer-risk", onClaude, [claude({ weekly: 30 }), agy({ teamfood: 50 })], policy),
    ).toEqual({ pick: "antigravityCli/gemini-4-neon-2", reason: "hard_floor", effort: "xhigh" });
  });

  it("finds no route when no candidate can run", () => {
    expect(route("shots", onClaude, [{ ...claude(), eligible: false }])).toEqual({ noRoute: [] });
  });

  it.each([
    { effort: "max", expected: "high" },
    { effort: "low", expected: "medium" },
    { effort: "turbo", expected: undefined },
  ])("maps effort $effort to the nearest offered level", ({ effort, expected }) => {
    const policy = {
      ...DEFAULT_AGENT_ROUTING_POLICY,
      roles: {
        ...DEFAULT_AGENT_ROUTING_POLICY.roles,
        shots: {
          followCaller: false,
          candidates: [{ provider: "antigravityCli", model: "gemini-4-neon", effort }],
        },
      },
    };
    expect(route("shots", null, [agy()], policy)).toEqual({
      pick: "antigravityCli/gemini-4-neon",
      reason: "no_usage_data",
      effort: expected,
    });
  });

  it("sets effort on the select an agent marks as its reasoning control", () => {
    const result = resolveAgentRoute({
      role: "shots",
      policy: DEFAULT_AGENT_ROUTING_POLICY,
      providers: [
        agy(undefined, {
          models: [
            {
              id: "hydrogen-l-tf",
              options: [
                { id: "effort", values: ["low", "high"] },
                { id: "thought_level", values: ["medium", "high"], reasoning: true },
              ],
            },
          ],
        }),
      ],
      caller: null,
      now: NOW,
    });
    expect(result.type === "route" && result.chosen.options).toEqual([
      { id: "thought_level", value: "high" },
    ]);
  });

  describe("mixed-family review slots", () => {
    const callerNeon = { providerInstanceId: "antigravityCli", model: "gemini-4-neon-2" };

    it("assigns slot 0 to Family B and slot 1 to Family A at top tier high for reviewer-core", () => {
      const providers = [claude({ weekly: 60 }), agy({ teamfood: 80, thirdParty: 10, flash: 100 })];
      expect(
        route("reviewer-core", callerNeon, providers, DEFAULT_AGENT_ROUTING_POLICY, { slot: 0 }),
      ).toEqual({
        pick: "claudeAgent/claude-opus-5-5",
        reason: "headroom_gap",
        effort: "high",
        family: "anthropic",
        mixed: true,
      });
      expect(
        route("reviewer-core", callerNeon, providers, DEFAULT_AGENT_ROUTING_POLICY, { slot: 1 }),
      ).toEqual({
        pick: "antigravityCli/gemini-4-neon-2",
        reason: "default",
        effort: "high",
        family: "gemini",
        mixed: true,
      });
    });

    it("chooses between claudeAgent and antigravityCli Third-Party Models using headroom and short-window tie-breaker", () => {
      // Non-caller Anthropic slot: 60% 7d weekly vs 50% 20h pool -> 10 <= 15, shorter window wins.
      expect(
        route(
          "reviewer-core",
          callerNeon,
          [claude({ weekly: 60 }), agy({ teamfood: 40, thirdParty: 50 })],
          DEFAULT_AGENT_ROUTING_POLICY,
          { slot: 0 },
        ),
      ).toEqual({
        pick: "antigravityCli/fable-5.2",
        reason: "short_window_tie",
        effort: "high",
        family: "anthropic",
        mixed: true,
      });

      // Past 15-point tie margin (66 vs 50), claudeAgent wins.
      expect(
        route(
          "reviewer-core",
          callerNeon,
          [claude({ weekly: 66 }), agy({ teamfood: 40, thirdParty: 50 })],
          DEFAULT_AGENT_ROUTING_POLICY,
          { slot: 0 },
        ),
      ).toEqual({
        pick: "claudeAgent/claude-opus-5-5",
        reason: "headroom_gap",
        effort: "high",
        family: "anthropic",
        mixed: true,
      });
    });

    it("alternates B, A, C, then highest headroom across 4+ risk-flag slots", () => {
      const providers = [
        claude({ weekly: 75 }),
        agy({ teamfood: 40, thirdParty: 10 }),
        codex({ weekly: 50 }),
      ];
      expect(
        route("reviewer-risk", callerNeon, providers, DEFAULT_AGENT_ROUTING_POLICY, { slot: 0 }),
      ).toMatchObject({
        pick: "claudeAgent/claude-opus-5-5",
        effort: "xhigh",
        family: "anthropic",
        mixed: true,
      });
      expect(
        route("reviewer-risk", callerNeon, providers, DEFAULT_AGENT_ROUTING_POLICY, { slot: 1 }),
      ).toMatchObject({
        pick: "antigravityCli/gemini-4-neon-2",
        effort: "xhigh",
        family: "gemini",
        mixed: true,
      });
      expect(
        route("reviewer-risk", callerNeon, providers, DEFAULT_AGENT_ROUTING_POLICY, { slot: 2 }),
      ).toMatchObject({
        pick: "codex/gpt-6-astra",
        effort: "xhigh",
        family: "openai",
        mixed: true,
      });
      expect(
        route("reviewer-risk", callerNeon, providers, DEFAULT_AGENT_ROUTING_POLICY, { slot: 3 }),
      ).toMatchObject({
        pick: "claudeAgent/claude-opus-5-5",
        effort: "xhigh",
        family: "anthropic",
        mixed: true,
      });
    });

    it("keeps single-family fallback on top tier and never drops to mid tier", () => {
      const providers = [claude({ weekly: 10 }), agy({ teamfood: 40, thirdParty: 5, flash: 100 })];
      expect(
        route("reviewer-core", callerNeon, providers, DEFAULT_AGENT_ROUTING_POLICY, { slot: 0 }),
      ).toEqual({
        pick: "antigravityCli/gemini-4-neon-2",
        reason: "default",
        effort: "high",
        family: "gemini",
        mixed: false,
      });
      expect(
        route("reviewer-core", callerNeon, providers, DEFAULT_AGENT_ROUTING_POLICY, { slot: 1 }),
      ).toEqual({
        pick: "antigravityCli/gemini-4-neon-2",
        reason: "default",
        effort: "high",
        family: "gemini",
        mixed: false,
      });
    });

    it("returns no_route when every top-tier family is at or below the hard floor, ignoring mid tier", () => {
      const providers = [claude({ weekly: 15 }), agy({ teamfood: 15, thirdParty: 10, flash: 100 })];
      expect(
        route("reviewer-core", callerNeon, providers, DEFAULT_AGENT_ROUTING_POLICY, { slot: 0 }),
      ).toEqual({
        noRoute: [
          "claude-opus-5-5 15",
          "claude-fable-5-2 15",
          "gemini-4-neon-2 15",
          "gemini-4-neon 15",
          "fable-5.2 10",
          "opus-5.5 10",
        ],
      });
    });

    it("respects implementerFamily override and keeps caller's family sticky only when caller matches Family A", () => {
      expect(
        route(
          "reviewer-core",
          onClaude,
          [claude({ weekly: 50 }), agy({ teamfood: 40, thirdParty: 45 })],
          DEFAULT_AGENT_ROUTING_POLICY,
          { slot: 1 },
        ),
      ).toMatchObject({
        pick: "claudeAgent/claude-opus-5-5",
        reason: "default",
        family: "anthropic",
      });

      expect(
        route(
          "reviewer-core",
          onClaude,
          [claude({ weekly: 50 }), agy({ teamfood: 40, thirdParty: 45 })],
          DEFAULT_AGENT_ROUTING_POLICY,
          { slot: 0, implementerFamily: "gemini" },
        ),
      ).toMatchObject({
        pick: "antigravityCli/fable-5.2",
        reason: "short_window_tie",
        family: "anthropic",
      });
    });
  });
});

describe("resolveAgentRoutingPolicy", () => {
  it("applies each override and keeps the default elsewhere", () => {
    const shots = {
      followCaller: true,
      candidates: [{ provider: "claudeAgent", model: "claude-sonnet-5-5" }],
    };
    const policy = resolveAgentRoutingPolicy({
      ...DEFAULT_SERVER_SETTINGS.agentRouting,
      gapPoints: 10,
      roles: { ...DEFAULT_SERVER_SETTINGS.agentRouting.roles, shots },
    });
    expect(policy.floors).toEqual({ ...DEFAULT_AGENT_ROUTING_POLICY.floors, gapPoints: 10 });
    expect(policy.roles.shots).toBe(shots);
    expect(policy.roles.question).toBe(DEFAULT_AGENT_ROUTING_POLICY.roles.question);
  });
});
