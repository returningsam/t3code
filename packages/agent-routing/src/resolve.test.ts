import { DEFAULT_SERVER_SETTINGS, type AgentRoutingRole } from "@t3tools/contracts";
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
  { id: "gemini-4-neon", options: effort("medium", "high") },
  { id: "auto" },
  { id: "fable-5.2", options: effort("low", "medium", "high", "max") },
  { id: "opus-5.5", options: effort("low", "medium", "high", "max") },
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
              ...pool("Gemini Teamfood Models", usage.teamfood, ["gemini-4-neon"]),
              ...pool("Gemini Pro Next", usage.proNext, ["auto"]),
              ...pool("Third-Party Models", usage.thirdParty, ["fable-5.2", "opus-5.5"]),
              ...extra,
            ],
          },
        }),
    ...instance,
  };
};

const onClaude = { providerInstanceId: "claudeAgent", model: "claude-opus-5-5" };
const onAgy = { providerInstanceId: "antigravityCli", model: "gemini-4-neon" };

function route(
  role: AgentRoutingRole,
  caller: AgentRouteInput["caller"],
  providers: ReadonlyArray<RoutingProvider>,
  policy = DEFAULT_AGENT_ROUTING_POLICY,
) {
  const result = resolveAgentRoute({ role, policy, providers, caller, now: NOW });
  if (result.type === "no_route") {
    return { noRoute: result.candidates.map((c) => `${c.model} ${c.leftPercent}`) };
  }
  const { providerInstanceId, model, options } = result.chosen;
  return {
    pick: `${providerInstanceId}/${model}`,
    reason: result.reason,
    effort: options?.[0]?.value,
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
      expected: { pick: "antigravityCli/gemini-4-neon", reason: "no_usage_data", effort: "high" },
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
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ session: 20, weekly: 80 }), agy({ teamfood: 46 })],
      expected: { pick: "antigravityCli/gemini-4-neon", reason: "headroom_gap", effort: "high" },
    },
    // A driver kind resolves to the caller's instance, then the default instance, then any.
    {
      name: "routes a driver kind to the caller's own instance",
      role: "question",
      caller: { providerInstanceId: "agy-deny", model: "gemini-4-neon" },
      providers: [claude(), agy(), agy(undefined, { providerInstanceId: "agy-deny" })],
      expected: { pick: "agy-deny/hydrogen-l-tf", reason: "no_usage_data", effort: "medium" },
    },
    {
      name: "routes a driver kind to its default instance otherwise",
      role: "shots",
      caller: onClaude,
      providers: [claude(), agy(undefined, { providerInstanceId: "agy-deny" }), agy()],
      expected: { pick: "antigravityCli/hydrogen-l-tf", reason: "no_usage_data", effort: "high" },
    },
    {
      name: "routes a driver kind to the first eligible instance when the default can't run",
      role: "shots",
      caller: onClaude,
      providers: [
        claude(),
        agy(undefined, { eligible: false }),
        agy(undefined, { providerInstanceId: "agy-deny" }),
      ],
      expected: { pick: "agy-deny/hydrogen-l-tf", reason: "no_usage_data", effort: "high" },
    },
    // Hard floor.
    {
      name: "excludes a model at exactly the hard floor",
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ weekly: 15 }), agy({ teamfood: 50 })],
      expected: { pick: "antigravityCli/gemini-4-neon", reason: "hard_floor", effort: "high" },
    },
    {
      name: "keeps a model just above the hard floor",
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ weekly: 16 }), agy({ teamfood: 10, proNext: 10, thirdParty: 10 })],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "default", effort: "high" },
    },
    {
      name: "finds no route when every candidate is at the floor",
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ weekly: 15 }), agy({ teamfood: 5, proNext: 0, thirdParty: 15 })],
      expected: {
        noRoute: [
          "claude-opus-5-5 15",
          "claude-fable-5-2 15",
          "gemini-4-neon 5",
          "auto 0",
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
      name: "prefers a known healthy candidate over an unknown default",
      role: "implementer-high",
      caller: onAgy,
      providers: [claude({ weekly: 50 }), agy()],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "headroom_gap", effort: "high" },
    },
    {
      name: "prefers a known candidate above the floor over an unknown default",
      role: "implementer-high",
      caller: onAgy,
      providers: [claude({ weekly: 20 }), agy()],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "headroom_gap", effort: "high" },
    },
    {
      name: "uses an unknown candidate when every known one is at the floor",
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ weekly: 10 }), agy()],
      expected: { pick: "antigravityCli/gemini-4-neon", reason: "hard_floor", effort: "high" },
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
    // Pool fallback.
    {
      name: "falls back to the best healthy pool on the caller's instance first",
      role: "implementer-high",
      caller: onAgy,
      providers: [claude({ weekly: 90 }), agy({ teamfood: 20, proNext: 40, thirdParty: 60 })],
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
      name: "leaves the instance when none of its pools is healthy",
      role: "implementer-high",
      caller: onAgy,
      providers: [claude({ weekly: 90 }), agy({ teamfood: 20, proNext: 29, thirdParty: 10 })],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "headroom_gap", effort: "high" },
    },
    // Sticky default and the gap.
    {
      name: "keeps a default at exactly the sticky floor",
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ weekly: 30 }), agy({ teamfood: 54 })],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "default", effort: "high" },
    },
    {
      name: "leaves the default on a gap of exactly 25",
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ weekly: 40 }), agy({ teamfood: 65, proNext: 20, thirdParty: 20 })],
      expected: { pick: "antigravityCli/gemini-4-neon", reason: "headroom_gap", effort: "high" },
    },
    {
      name: "keeps the default on a gap of 24",
      role: "implementer-high",
      caller: onClaude,
      providers: [claude({ weekly: 40 }), agy({ teamfood: 64 })],
      expected: { pick: "claudeAgent/claude-opus-5-5", reason: "default", effort: "high" },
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
      caller: { providerInstanceId: "antigravityCli", model: "auto" },
      providers: [claude(), agy()],
      expected: { pick: "antigravityCli/auto", reason: "no_usage_data", effort: undefined },
    },
  ] as const)("$name", ({ role, caller, providers, expected }) => {
    expect(route(role, caller, providers)).toEqual(expected);
  });

  it("never keeps a default at the hard floor when it is at or above the sticky floor", () => {
    const policy = {
      ...DEFAULT_AGENT_ROUTING_POLICY,
      floors: { ...DEFAULT_AGENT_ROUTING_POLICY.floors, hardFloorPercent: 30 },
    };
    expect(
      route("implementer-high", onClaude, [claude({ weekly: 30 }), agy({ teamfood: 50 })], policy),
    ).toEqual({ pick: "antigravityCli/gemini-4-neon", reason: "hard_floor", effort: "high" });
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
