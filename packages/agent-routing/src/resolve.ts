import type {
  AgentRoutingPolicy,
  AgentRoutingReason,
  AgentRoutingRole,
  ProviderOptionDescriptor,
} from "@t3tools/contracts";
import { claudeWindowLimitsModel, isUsageWindowActive } from "@t3tools/shared/usageLimits";

import { AGENT_ROUTING_EFFORT_LEVELS, CALLER_MODEL } from "./policy.ts";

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
    }
  /** No candidate is eligible, or every one with usage is at the hard floor and none lacks usage. */
  | { readonly type: "no_route"; readonly candidates: ReadonlyArray<RoutedCandidate> };

const EFFORT_OPTION_IDS = new Set(["effort", "reasoningEffort"]);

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

/**
 * The role's candidates on eligible instances that advertise the model, first occurrence kept.
 * A driver kind names the caller's instance when it runs that driver, else the instance whose id is
 * the driver kind, else the first eligible instance of it.
 */
function expandCandidates(input: AgentRouteInput): ReadonlyArray<RoutedCandidate> {
  const { caller, providers } = input;
  const callerProvider = providers.find(
    (provider) => provider.providerInstanceId === caller?.providerInstanceId && provider.eligible,
  );
  const instanceFor = (name: string) => {
    if (!providers.some((provider) => provider.driverKind === name)) {
      return providers.find(
        (provider) => provider.providerInstanceId === name && provider.eligible,
      );
    }
    const ofDriver = providers.filter(
      (provider) => provider.driverKind === name && provider.eligible,
    );
    return (
      (callerProvider?.driverKind === name ? callerProvider : undefined) ??
      ofDriver.find((provider) => provider.providerInstanceId === name) ??
      ofDriver[0]
    );
  };
  const seen = new Set<string>();
  const candidates: Array<RoutedCandidate> = [];
  for (const entry of input.policy.roles[input.role].candidates) {
    const provider = instanceFor(entry.provider);
    if (provider === undefined) continue;
    const onCaller = provider === callerProvider;
    const model =
      entry.model === CALLER_MODEL ? (onCaller ? caller?.model : undefined) : entry.model;
    if (model === undefined) continue;
    const advertised = provider.models.find((candidate) => candidate.id === model);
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
}

type KnownCandidate = RoutedCandidate & { readonly leftPercent: number };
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

/** Picks a provider instance, model, and effort for a role from the policy and usage windows. */
export function resolveAgentRoute(input: AgentRouteInput): AgentRoute {
  const { followCaller } = input.policy.roles[input.role];
  const { hardFloorPercent, stickyFloorPercent, gapPoints, tiePoints } = input.policy.floors;
  const candidates = expandCandidates(input);
  const route = (chosen: RoutedCandidate, reason: Exclude<AgentRoutingReason, "explicit_target">) =>
    ({ type: "route", chosen, reason, candidates }) as const;
  const first = candidates[0];
  if (first === undefined) return { type: "no_route", candidates };
  const onCaller = candidates.filter(
    (candidate) => candidate.providerInstanceId === input.caller?.providerInstanceId,
  );
  const fallback = followCaller
    ? (onCaller.find((candidate) => candidate.model === input.caller?.model) ?? onCaller[0])
    : first;

  const known = candidates.filter(isKnown);
  if (known.length === 0) return route(fallback ?? first, "no_usage_data");
  const alive = known.filter((candidate) => candidate.leftPercent > hardFloorPercent);
  if (alive.length === 0) {
    const unknown = candidates.filter((candidate) => !isKnown(candidate));
    if (unknown[0] === undefined) return { type: "no_route", candidates };
    const chosen = fallback !== undefined && !isKnown(fallback) ? fallback : unknown[0];
    return route(chosen, chosen === fallback ? "default" : "hard_floor");
  }

  const healthy = (candidate: KnownCandidate) =>
    candidate.leftPercent > hardFloorPercent && candidate.leftPercent >= stickyFloorPercent;
  const leaveReason =
    fallback !== undefined && isKnown(fallback) && fallback.leftPercent <= hardFloorPercent
      ? "hard_floor"
      : "headroom_gap";
  // Once the default is left: among healthy picks within tiePoints of the best, the shorter window wins.
  const best = (pool: ReadonlyArray<KnownCandidate>, reason: typeof leaveReason) => {
    const top = highest(pool, fallback);
    if (top === fallback) return route(top, "default");
    // An unknown duration is never shorter, and never beaten as shorter.
    const duration = (candidate: KnownCandidate) => candidate.windowDurationMins ?? Infinity;
    const shorter =
      healthy(top) && top.windowDurationMins !== undefined
        ? pool.filter(
            (candidate) =>
              healthy(candidate) &&
              top.leftPercent - candidate.leftPercent <= tiePoints &&
              duration(candidate) < duration(top),
          )
        : [];
    if (shorter.length === 0) return route(top, reason);
    return route(
      shorter.reduce((pick, candidate) =>
        duration(candidate) < duration(pick) ||
        (duration(candidate) === duration(pick) && candidate.leftPercent > pick.leftPercent)
          ? candidate
          : pick,
      ),
      "short_window_tie",
    );
  };

  if (!followCaller) {
    const chosen = alive.find(healthy) ?? highest(alive);
    return route(chosen, chosen === fallback ? "default" : leaveReason);
  }
  if (fallback === undefined) return best(alive, "headroom_gap");
  if (isKnown(fallback) && healthy(fallback)) {
    const others = alive.filter((candidate) => candidate !== fallback);
    return others.some((candidate) => candidate.leftPercent - fallback.leftPercent >= gapPoints)
      ? best(others, "headroom_gap")
      : route(fallback, "default");
  }
  const pool = alive.filter(
    (candidate) =>
      candidate !== fallback &&
      candidate.providerInstanceId === fallback.providerInstanceId &&
      healthy(candidate),
  );
  if (pool.length > 0) return route(highest(pool), "pool_fallback");
  return best(alive, leaveReason);
}
