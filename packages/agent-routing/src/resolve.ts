import type {
  AgentRoutingCandidate,
  AgentRoutingMixedReview,
  AgentRoutingPolicy,
  AgentRoutingReason,
  AgentRoutingRole,
  ProviderOptionDescriptor,
} from "@t3tools/contracts";
import { claudeWindowLimitsModel, isUsageWindowActive } from "@t3tools/shared/usageLimits";

import {
  AGENT_ROUTING_EFFORT_LEVELS,
  CALLER_MODEL,
  DEFAULT_ANTIGRAVITY_ROLES,
  isTopTierModel,
  MIXED_REVIEW_ROLES,
  modelFamily,
  SAME_PROVIDER_ROLES,
  TOP_TIER_ROLES,
} from "./policy.ts";

/** One window as `orchestrator_capabilities` reports it. */
export interface RoutingUsageWindow {
  readonly id?: string | undefined;
  readonly label: string;
  readonly kind?: "session" | "weekly" | "monthly" | "other" | undefined;
  readonly leftPercent: number;
  readonly resetsAt?: string | undefined;
  readonly windowDurationMins?: number | undefined;
  readonly modelIds?: ReadonlyArray<string> | undefined;
  readonly providerIds?: ReadonlyArray<string> | undefined;
}

export interface RoutingModelOption {
  readonly id: string;
  readonly values: ReadonlyArray<string | boolean>;
  /** Set when the agent marks this select as its reasoning control. */
  readonly reasoning?: boolean | undefined;
}

export interface RoutingProvider {
  readonly providerInstanceId: string;
  readonly driverKind: string;
  readonly displayName?: string | undefined;
  /** An `antigravityCli` instance's resolved Auto escalation setting, when the caller knows it. */
  readonly autoModeEscalations?: "deny" | "ask" | undefined;
  /** False when the instance cannot run a child task for this caller. */
  readonly eligible: boolean;
  readonly models: ReadonlyArray<{
    readonly id: string;
    readonly options?: ReadonlyArray<RoutingModelOption> | undefined;
  }>;
  /** Absent while agents may not see usage, or when the provider reports none. */
  readonly usage?: { readonly windows: ReadonlyArray<RoutingUsageWindow> } | undefined;
}

export interface RoutedCandidate {
  readonly providerInstanceId: string;
  readonly model: string;
  /** The lowest `leftPercent` among the windows that apply to this model; undefined when none do. */
  readonly leftPercent: number | undefined;
  readonly window: RoutingUsageWindow["kind"];
  readonly windowDurationMins: number | undefined;
  readonly options: ReadonlyArray<{ readonly id: string; readonly value: string }> | undefined;
}

export type AgentRoute =
  | {
      readonly type: "route";
      readonly chosen: RoutedCandidate;
      readonly reason: Exclude<AgentRoutingReason, "explicit_target">;
      readonly candidates: ReadonlyArray<RoutedCandidate>;
      readonly family?: string | undefined;
      readonly mixed?: boolean | undefined;
    }
  /** No candidate is eligible, or every one with usage is at the hard floor and none lacks usage. */
  | {
      readonly type: "no_route";
      readonly candidates: ReadonlyArray<RoutedCandidate>;
      /** Set when same-provider pinning limited candidates to this provider instance. */
      readonly scopedProvider?: string | undefined;
    };

const EFFORT_OPTION_IDS = new Set(["effort", "reasoningEffort"]);
const ANTIGRAVITY_CLI_DRIVER = "antigravityCli";
const isAntigravityAuto = (driverKind: string, model: string) =>
  (driverKind === ANTIGRAVITY_CLI_DRIVER || driverKind === "antigravity") &&
  model.toLowerCase() === "auto";

/**
 * Matches an Antigravity CLI instance that runs "Deny and continue". Its resolved escalation
 * setting decides; only when that is unknown does a `deny` in its id or name count.
 */
export function isCoordinatedAntigravityInstance(provider: {
  readonly driverKind: string;
  readonly providerInstanceId: string;
  readonly displayName?: string | undefined;
  readonly autoModeEscalations?: "deny" | "ask" | undefined;
}): boolean {
  if (provider.driverKind !== ANTIGRAVITY_CLI_DRIVER) return false;
  if (provider.autoModeEscalations !== undefined) return provider.autoModeEscalations === "deny";
  return (
    /deny/i.test(provider.providerInstanceId) ||
    (provider.displayName !== undefined && /deny/i.test(provider.displayName))
  );
}

/** The offered effort closest to `effort`: `xhigh` steps up to `max`, others step down first. */
function nearestEffort(offered: ReadonlyArray<string>, effort: string) {
  if (offered.includes(effort)) return effort;
  const rank = AGENT_ROUTING_EFFORT_LEVELS.indexOf(effort);
  if (rank === -1) return undefined;
  if (effort === "xhigh" && offered.includes("max")) return "max";
  const levels = AGENT_ROUTING_EFFORT_LEVELS.filter((level) => offered.includes(level));
  return (
    levels.findLast((level) => AGENT_ROUTING_EFFORT_LEVELS.indexOf(level) < rank) ??
    levels.find((level) => AGENT_ROUTING_EFFORT_LEVELS.indexOf(level) > rank)
  );
}

/** A model's select controls as routing reads them. */
export function routingModelOptions(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<RoutingModelOption> | undefined {
  return descriptors?.flatMap((descriptor) =>
    descriptor.type === "select"
      ? [
          {
            id: descriptor.id,
            values: descriptor.options.map((choice) => choice.id),
            reasoning: descriptor.role === "reasoning",
          },
        ]
      : [],
  );
}

/** The select routing sets effort on: the agent's marked reasoning control, else a known effort id. */
export function effortControl(options: ReadonlyArray<RoutingModelOption> | undefined) {
  return (
    options?.find((option) => option.reasoning === true) ??
    options?.find((option) => EFFORT_OPTION_IDS.has(option.id))
  );
}

function effortOptions(model: RoutingProvider["models"][number] | undefined, effort?: string) {
  const option = effortControl(model?.options);
  if (option === undefined || effort === undefined) return undefined;
  const value = nearestEffort(
    option.values.filter((entry) => typeof entry === "string"),
    effort,
  );
  return value === undefined ? undefined : [{ id: option.id, value }];
}

/** Claude names a model's own weekly window `seven_day_<model>` and labels it `Weekly · <Model>`. */
function claudeWindowId(window: RoutingUsageWindow) {
  if (window.id?.startsWith("seven_day_")) return window.id;
  const name = /^Weekly · (.+)$/.exec(window.label)?.[1];
  return name === undefined
    ? window.id
    : `seven_day_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
}

function windowApplies(driverKind: string, window: RoutingUsageWindow, model: string, now: number) {
  if (!isUsageWindowActive(window, now)) return false;
  if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
  if (window.providerIds !== undefined && !window.providerIds.includes(model.split("/")[0] ?? "")) {
    return false;
  }
  const id = driverKind === "claudeAgent" ? claudeWindowId(window) : undefined;
  return id === undefined || claudeWindowLimitsModel({ id }, model);
}

function bottleneck(provider: RoutingProvider, model: string, now: number) {
  let lowest: RoutingUsageWindow | undefined;
  for (const window of provider.usage?.windows ?? []) {
    if (!windowApplies(provider.driverKind, window, model, now)) continue;
    if (lowest === undefined || window.leftPercent < lowest.leftPercent) lowest = window;
  }
  return {
    leftPercent: lowest?.leftPercent,
    window: lowest?.kind,
    windowDurationMins: lowest?.windowDurationMins,
  };
}

function makeInstanceResolver(
  role: AgentRoutingRole,
  providers: ReadonlyArray<RoutingProvider>,
  callerProvider: RoutingProvider | undefined,
  coordinatedDispatch: boolean,
) {
  return (name: string) => {
    if (!providers.some((provider) => provider.driverKind === name)) {
      return providers.find(
        (provider) => provider.providerInstanceId === name && provider.eligible,
      );
    }
    const ofDriver = providers.filter(
      (provider) => provider.driverKind === name && provider.eligible,
    );
    if (name === ANTIGRAVITY_CLI_DRIVER) {
      const defaultInstance = ofDriver.find((provider) => provider.providerInstanceId === name);
      if (DEFAULT_ANTIGRAVITY_ROLES.has(role)) {
        return (
          (callerProvider?.driverKind === name && !isCoordinatedAntigravityInstance(callerProvider)
            ? callerProvider
            : undefined) ??
          defaultInstance ??
          ofDriver.find((provider) => !isCoordinatedAntigravityInstance(provider)) ??
          ofDriver[0]
        );
      }
      const callerInstance = callerProvider?.driverKind === name ? callerProvider : undefined;
      // An unconfigured default instance also resolves to "deny"; a separate one is the deliberate pick.
      const coordinatedInstance =
        ofDriver.find(
          (provider) =>
            provider.providerInstanceId !== name && isCoordinatedAntigravityInstance(provider),
        ) ?? ofDriver.find(isCoordinatedAntigravityInstance);
      return (
        (coordinatedDispatch
          ? (coordinatedInstance ?? callerInstance)
          : (callerInstance ?? coordinatedInstance)) ??
        defaultInstance ??
        ofDriver[0]
      );
    }
    return (
      (callerProvider?.driverKind === name ? callerProvider : undefined) ??
      ofDriver.find((provider) => provider.providerInstanceId === name) ??
      ofDriver[0]
    );
  };
}

/**
 * The role's candidates on eligible instances that advertise the model, first occurrence kept.
 * A driver kind resolves via `instanceFor`; for `antigravityCli`, coordinated roles prefer the
 * first eligible "deny" instance while `question` and `shots` keep the default instance.
 */
function expandCandidates(
  entries: ReadonlyArray<AgentRoutingCandidate>,
  input: Pick<AgentRouteInput, "caller" | "now">,
  callerProvider: RoutingProvider | undefined,
  resolvedCallerInstanceId: string | undefined,
  instanceFor: (name: string) => RoutingProvider | undefined,
  requireTopTierCaller: boolean,
): ReadonlyArray<RoutedCandidate> {
  const seen = new Set<string>();
  const candidates: Array<RoutedCandidate> = [];
  for (const entry of entries) {
    const provider = instanceFor(entry.provider);
    if (provider === undefined) continue;
    const onCaller =
      callerProvider !== undefined &&
      (provider === callerProvider || provider.providerInstanceId === resolvedCallerInstanceId);
    const model =
      entry.model === CALLER_MODEL ? (onCaller ? input.caller?.model : undefined) : entry.model;
    if (model === undefined) continue;
    // Never route to Gemini Pro Next (`auto`), even from a caller fallback or stale saved override.
    if (isAntigravityAuto(provider.driverKind, model)) continue;
    if (entry.model === CALLER_MODEL && requireTopTierCaller && !isTopTierModel(model)) continue;
    const advertised =
      provider.models.find((candidate) => candidate.id === model) ??
      (entry.model === CALLER_MODEL
        ? callerProvider?.models.find((candidate) => candidate.id === model)
        : undefined);
    // The caller's model runs already, even where an alias hides it from the list.
    if (advertised === undefined && entry.model !== CALLER_MODEL) continue;
    const key = JSON.stringify([provider.providerInstanceId, model]);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({
      providerInstanceId: provider.providerInstanceId,
      model,
      ...bottleneck(provider, model, input.now),
      options: effortOptions(advertised, entry.effort),
    });
  }
  return candidates;
}

export interface AgentRouteInput {
  readonly role: AgentRoutingRole;
  readonly policy: AgentRoutingPolicy;
  readonly providers: ReadonlyArray<RoutingProvider>;
  readonly caller: { readonly providerInstanceId: string; readonly model: string } | null;
  readonly now: number;
  readonly mixedReview?: AgentRoutingMixedReview | undefined;
  /** True for new-thread dispatch (`orchestrator_capabilities`): allows cross-provider `implementer-*` routing and prefers the coordinated Antigravity "deny" instance over the caller's instance. */
  readonly coordinatedDispatch?: boolean | undefined;
}

type KnownCandidate = RoutedCandidate & { readonly leftPercent: number };
type RouteReason = Exclude<AgentRoutingReason, "explicit_target">;
const isKnown = (candidate: RoutedCandidate): candidate is KnownCandidate =>
  candidate.leftPercent !== undefined;

/** Highest headroom; `prefer` wins a tie, else the earlier candidate. */
const highest = (pool: ReadonlyArray<KnownCandidate>, prefer?: RoutedCandidate) =>
  pool.reduce((best, candidate) =>
    candidate.leftPercent > best.leftPercent ||
    (candidate.leftPercent === best.leftPercent && candidate === prefer)
      ? candidate
      : best,
  );

const isHealthy = (candidate: KnownCandidate, floors: AgentRoutingPolicy["floors"]) =>
  candidate.leftPercent > floors.hardFloorPercent &&
  candidate.leftPercent >= floors.stickyFloorPercent;

/** Picks the top candidate among equal-priority non-default options, applying the short-window tie-breaker. */
function bestKnown(
  pool: ReadonlyArray<KnownCandidate>,
  floors: AgentRoutingPolicy["floors"],
  prefer?: RoutedCandidate,
): { readonly chosen: KnownCandidate; readonly tied: boolean } {
  const top = highest(pool, prefer);
  if (top === prefer) return { chosen: top, tied: false };
  // An unknown duration is never shorter, and never beaten as shorter.
  const duration = (candidate: KnownCandidate) => candidate.windowDurationMins ?? Infinity;
  const shorter =
    isHealthy(top, floors) && top.windowDurationMins !== undefined
      ? pool.filter(
          (candidate) =>
            isHealthy(candidate, floors) &&
            top.leftPercent - candidate.leftPercent <= floors.tiePoints &&
            duration(candidate) < duration(top),
        )
      : [];
  if (shorter.length === 0) return { chosen: top, tied: false };
  return {
    chosen: shorter.reduce((pick, candidate) =>
      duration(candidate) < duration(pick) ||
      (duration(candidate) === duration(pick) && candidate.leftPercent > pick.leftPercent)
        ? candidate
        : pick,
    ),
    tied: true,
  };
}

interface PoolPickOptions {
  readonly followCaller: boolean;
  readonly sameProvider: boolean;
  readonly preferCallerModel: boolean;
  readonly callerModel: string | undefined;
  readonly isCallerCandidate: (candidate: RoutedCandidate) => boolean;
  readonly floors: AgentRoutingPolicy["floors"];
}

type PoolPick =
  | {
      readonly type: "route";
      readonly chosen: RoutedCandidate;
      readonly reason: RouteReason;
      readonly scoped: ReadonlyArray<RoutedCandidate>;
    }
  | { readonly type: "no_route"; readonly scoped: ReadonlyArray<RoutedCandidate> };

function pickFromPool(
  candidates: ReadonlyArray<RoutedCandidate>,
  options: PoolPickOptions,
): PoolPick {
  const { followCaller, sameProvider, preferCallerModel, callerModel, isCallerCandidate, floors } =
    options;
  const { hardFloorPercent, gapPoints } = floors;
  const onCaller = candidates.filter(isCallerCandidate);
  const scoped = sameProvider && onCaller.length > 0 ? onCaller : candidates;
  const route = (chosen: RoutedCandidate, reason: RouteReason): PoolPick => ({
    type: "route",
    chosen,
    reason,
    scoped,
  });
  const first = scoped[0];
  if (first === undefined) return { type: "no_route", scoped };
  const scopedCaller = sameProvider && onCaller.length > 0 ? scoped : onCaller;
  const fallback = followCaller
    ? ((preferCallerModel
        ? scopedCaller.find((candidate) => candidate.model === callerModel)
        : undefined) ?? scopedCaller[0])
    : first;

  const known = scoped.filter(isKnown);
  if (known.length === 0) return route(fallback ?? first, "no_usage_data");
  const alive = known.filter((candidate) => candidate.leftPercent > hardFloorPercent);
  if (alive.length === 0) {
    const unknown = scoped.filter((candidate) => !isKnown(candidate));
    if (unknown[0] === undefined) return { type: "no_route", scoped };
    const chosen = fallback !== undefined && !isKnown(fallback) ? fallback : unknown[0];
    return route(chosen, chosen === fallback ? "default" : "hard_floor");
  }

  const leaveReason: RouteReason =
    fallback !== undefined && isKnown(fallback) && fallback.leftPercent <= hardFloorPercent
      ? "hard_floor"
      : "headroom_gap";
  const best = (pool: ReadonlyArray<KnownCandidate>, reason: RouteReason) => {
    const { chosen, tied } = bestKnown(pool, floors, fallback);
    if (chosen === fallback) return route(chosen, "default");
    return route(chosen, tied ? "short_window_tie" : reason);
  };

  if (!followCaller) {
    const chosen = alive.find((candidate) => isHealthy(candidate, floors)) ?? highest(alive);
    return route(chosen, chosen === fallback ? "default" : leaveReason);
  }
  if (fallback === undefined) return best(alive, "headroom_gap");
  if (isKnown(fallback) && isHealthy(fallback, floors)) {
    if (sameProvider) return route(fallback, "default");
    const others = alive.filter((candidate) => candidate !== fallback);
    return others.some((candidate) => candidate.leftPercent - fallback.leftPercent >= gapPoints)
      ? best(others, "headroom_gap")
      : route(fallback, "default");
  }
  const pool = alive.filter(
    (candidate) =>
      candidate !== fallback &&
      candidate.providerInstanceId === fallback.providerInstanceId &&
      isHealthy(candidate, floors),
  );
  if (pool.length > 0) return route(highest(pool), "pool_fallback");
  return best(alive, leaveReason);
}

interface FamilyWinner {
  readonly family: string;
  readonly chosen: RoutedCandidate;
  readonly reason: RouteReason;
}

/** Picks the highest-priority family winner using Section 3 headroom and short-window tie rules. */
function bestFamilyWinner(
  winners: ReadonlyArray<FamilyWinner>,
  floors: AgentRoutingPolicy["floors"],
): FamilyWinner {
  const known = winners.filter((entry) => isKnown(entry.chosen));
  if (known.length === 0) return winners[0]!;
  const alive = known.filter((entry) => (entry.chosen.leftPercent ?? 0) > floors.hardFloorPercent);
  if (alive.length === 0) {
    return winners.find((entry) => !isKnown(entry.chosen)) ?? winners[0]!;
  }
  const { chosen } = bestKnown(
    alive.map((entry) => entry.chosen as KnownCandidate),
    floors,
  );
  return alive.find((entry) => entry.chosen === chosen) ?? alive[0]!;
}

/** Picks a top-tier family slot (B, A, C, then highest headroom), never dropping to mid tier. */
function resolveMixedReview(
  candidates: ReadonlyArray<RoutedCandidate>,
  driverByInstance: ReadonlyMap<string, string>,
  caller: AgentRouteInput["caller"],
  isCallerCandidate: (candidate: RoutedCandidate) => boolean,
  floors: AgentRoutingPolicy["floors"],
  mixedReview: AgentRoutingMixedReview,
): AgentRoute {
  if (candidates.length === 0) return { type: "no_route", candidates };
  const byFamily = new Map<string, Array<RoutedCandidate>>();
  for (const candidate of candidates) {
    const family = modelFamily(candidate.model, driverByInstance.get(candidate.providerInstanceId));
    const list = byFamily.get(family);
    if (list === undefined) byFamily.set(family, [candidate]);
    else list.push(candidate);
  }
  const callerFamily =
    caller === null
      ? undefined
      : modelFamily(caller.model, driverByInstance.get(caller.providerInstanceId));
  const familyA =
    mixedReview.implementerFamily === undefined
      ? callerFamily
      : modelFamily(mixedReview.implementerFamily);

  const winners: Array<FamilyWinner> = [];
  for (const [family, familyCandidates] of byFamily) {
    const sticky = family === familyA && family === callerFamily;
    const pick = pickFromPool(familyCandidates, {
      followCaller: true,
      sameProvider: false,
      preferCallerModel: sticky,
      callerModel: sticky ? caller?.model : undefined,
      isCallerCandidate: sticky ? isCallerCandidate : () => false,
      floors,
    });
    if (pick.type === "route") {
      winners.push({ family, chosen: pick.chosen, reason: pick.reason });
    }
  }
  if (winners.length === 0) return { type: "no_route", candidates };

  const familyAEntry = winners.find((entry) => entry.family === familyA);
  const remaining = winners.filter((entry) => entry.family !== familyA);
  const otherRanked: Array<FamilyWinner> = [];
  while (remaining.length > 0) {
    const next = bestFamilyWinner(remaining, floors);
    otherRanked.push(next);
    remaining.splice(remaining.indexOf(next), 1);
  }
  const ordered = [
    ...(otherRanked[0] === undefined ? [] : [otherRanked[0]]),
    ...(familyAEntry === undefined ? [] : [familyAEntry]),
    ...otherRanked.slice(1),
  ];
  const slot = Math.max(0, Math.floor(mixedReview.slot));
  const winner = slot < ordered.length ? ordered[slot]! : bestFamilyWinner(winners, floors);
  return {
    type: "route",
    chosen: winner.chosen,
    reason: winner.reason,
    candidates,
    family: winner.family,
    mixed: winners.length > 1,
  };
}

/** Picks a provider instance, model, and effort for a role from the policy and usage windows. */
export function resolveAgentRoute(input: AgentRouteInput): AgentRoute {
  const { role, policy, providers, caller, mixedReview, coordinatedDispatch = false } = input;
  const callerProvider = providers.find(
    (provider) => provider.providerInstanceId === caller?.providerInstanceId && provider.eligible,
  );
  const instanceFor = makeInstanceResolver(role, providers, callerProvider, coordinatedDispatch);
  const resolvedCallerInstanceId =
    callerProvider?.driverKind === ANTIGRAVITY_CLI_DRIVER
      ? (instanceFor(ANTIGRAVITY_CLI_DRIVER)?.providerInstanceId ??
        callerProvider.providerInstanceId)
      : callerProvider?.providerInstanceId;
  const isCallerCandidate = (candidate: RoutedCandidate) =>
    callerProvider !== undefined &&
    (candidate.providerInstanceId === callerProvider.providerInstanceId ||
      candidate.providerInstanceId === resolvedCallerInstanceId);

  const isMixed = mixedReview !== undefined && MIXED_REVIEW_ROLES.has(role);
  const entries = isMixed
    ? role === "reviewer-risk"
      ? policy.roles["reviewer-risk"].candidates
      : policy.roles["reviewer-risk"].candidates.map((candidate) => ({
          ...candidate,
          effort: "high",
        }))
    : policy.roles[role].candidates;
  const isTopTierRole = isMixed || TOP_TIER_ROLES.has(role);
  const candidates = expandCandidates(
    entries,
    input,
    callerProvider,
    resolvedCallerInstanceId,
    instanceFor,
    isTopTierRole,
  );

  if (isMixed) {
    const driverByInstance = new Map(
      providers.map((provider) => [provider.providerInstanceId, provider.driverKind]),
    );
    return resolveMixedReview(
      candidates,
      driverByInstance,
      caller,
      isCallerCandidate,
      policy.floors,
      mixedReview,
    );
  }

  const { followCaller } = policy.roles[role];
  const sameProvider =
    followCaller &&
    (role === "reviewer-core" || (!coordinatedDispatch && SAME_PROVIDER_ROLES.has(role)));
  const pick = pickFromPool(candidates, {
    followCaller,
    sameProvider,
    preferCallerModel: isTopTierRole,
    callerModel: caller?.model,
    isCallerCandidate,
    floors: policy.floors,
  });
  if (pick.type === "no_route") {
    const scopedToCaller =
      sameProvider && pick.scoped.length > 0 && pick.scoped.every(isCallerCandidate);
    return {
      type: "no_route",
      candidates: pick.scoped,
      ...(scopedToCaller && resolvedCallerInstanceId !== undefined
        ? { scopedProvider: resolvedCallerInstanceId }
        : {}),
    };
  }
  return { type: "route", chosen: pick.chosen, reason: pick.reason, candidates: pick.scoped };
}
