import { resolveAgentRoutingPolicy } from "@t3tools/agent-routing/policy";
import {
  isCoordinatedAntigravityInstance,
  resolveAgentRoute,
  routingModelOptions,
  type AgentRoute,
} from "@t3tools/agent-routing/resolve";
import type {
  AgentRoutingChoice,
  AgentRoutingMixedReview,
  AgentRoutingReport,
  AgentRoutingRole,
} from "@t3tools/contracts/agentRouting";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestratorMcpProviderCapability,
  OrchestratorMcpTarget,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";

import { instanceAutoModeEscalations } from "./coordinatedAntigravity.ts";

/** What routing reads on this server: providers, the caller, and usage while agents may see it. */
export interface AgentRoutingContext {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly parent:
    | { readonly projectId: ProjectId; readonly modelSelection: ModelSelection }
    | undefined;
  readonly now: number;
  /** The reasons an instance cannot run a child task, as `orchestrator_capabilities` lists them. */
  readonly constraintsOf: (provider: ServerProvider) => ReadonlyArray<string>;
  /** Undefined while agents may not see usage limits. */
  readonly usageOf:
    | ((provider: ServerProvider) => OrchestratorMcpProviderCapability["usage"])
    | undefined;
}

type Routed = Extract<AgentRoute, { readonly type: "route" }>;
type Unrouted = Extract<AgentRoute, { readonly type: "no_route" }>;

/** A thread can hold an alias of the slug its instance lists. */
const advertisedSlug = (provider: ServerProvider | undefined, model: string) =>
  provider?.models.find(
    (candidate) =>
      candidate.slug === model ||
      candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  )?.slug ?? model;

function routeAgentRole(
  role: AgentRoutingRole,
  context: AgentRoutingContext,
  coordinatedDispatch: boolean,
  mixedReview?: AgentRoutingMixedReview,
): { readonly route: AgentRoute; readonly hardFloorPercent: number } {
  const { parent, settings } = context;
  const caller = parent?.modelSelection;
  const policy = resolveAgentRoutingPolicy(settings.agentRouting);
  const defaultAntigravity = context.providers.find(
    (provider) =>
      provider.driver === "antigravityCli" &&
      provider.instanceId === "antigravityCli" &&
      provider.enabled,
  );
  const defaultAntigravityUsage =
    defaultAntigravity === undefined ? undefined : context.usageOf?.(defaultAntigravity);
  const route = resolveAgentRoute({
    role,
    policy,
    providers: context.providers.map((provider) => {
      const autoModeEscalations = instanceAutoModeEscalations(settings, provider);
      return {
        providerInstanceId: provider.instanceId,
        driverKind: provider.driver,
        ...(provider.displayName === undefined ? {} : { displayName: provider.displayName }),
        ...(autoModeEscalations === undefined ? {} : { autoModeEscalations }),
        eligible:
          (parent === undefined ||
            resolveProjectProviderInstanceEnabled(
              settings,
              parent.projectId,
              provider.instanceId,
            )) &&
          context.constraintsOf(provider).length === 0,
        models: provider.models.map((model) => ({
          id: model.slug,
          options: routingModelOptions(model.capabilities?.optionDescriptors),
        })),
        usage:
          context.usageOf?.(provider) ??
          (isCoordinatedAntigravityInstance({
            driverKind: provider.driver,
            providerInstanceId: provider.instanceId,
            displayName: provider.displayName,
            autoModeEscalations,
          })
            ? defaultAntigravityUsage
            : undefined),
      };
    }),
    caller:
      caller === undefined
        ? null
        : {
            providerInstanceId: caller.instanceId,
            model: advertisedSlug(
              context.providers.find((provider) => provider.instanceId === caller.instanceId),
              caller.model,
            ),
          },
    now: context.now,
    coordinatedDispatch,
    ...(mixedReview === undefined ? {} : { mixedReview }),
  });
  return { route, hardFloorPercent: policy.floors.hardFloorPercent };
}

function routingReport(role: AgentRoutingRole, route: Routed): AgentRoutingReport {
  const others = route.candidates.flatMap((candidate) =>
    candidate === route.chosen || candidate.leftPercent === undefined
      ? []
      : [
          {
            providerInstanceId: ProviderInstanceId.make(candidate.providerInstanceId),
            model: candidate.model,
            leftPercent: candidate.leftPercent,
            ...(candidate.window === undefined ? {} : { window: candidate.window }),
          },
        ],
  );
  const { leftPercent, window } = route.chosen;
  const known = leftPercent !== undefined || others.length > 0;
  return {
    role,
    reason: route.reason,
    ...(route.family === undefined ? {} : { family: route.family }),
    ...(route.mixed === undefined ? {} : { mixed: route.mixed }),
    ...(known
      ? {
          headroom: {
            ...(leftPercent === undefined ? {} : { leftPercent }),
            ...(window === undefined ? {} : { window }),
            ...(others.length === 0 ? {} : { others }),
          },
        }
      : {}),
  };
}

function noRouteMessage(role: AgentRoutingRole, route: Unrouted, hardFloorPercent: number) {
  if (route.candidates.length === 0) {
    return `No provider in the ${role} routing policy can run a child task here. Stop and ask the user before continuing.`;
  }
  const listed = route.candidates
    .map(({ providerInstanceId, model, leftPercent }) =>
      leftPercent === undefined
        ? `${providerInstanceId} ${model}`
        : `${providerInstanceId} ${model} (${leftPercent}% left)`,
    )
    .join(", ");
  const scope =
    route.scopedProvider === undefined
      ? `Every eligible ${role} pool`
      : `Every ${route.scopedProvider} pool for ${role}`;
  return `${scope} is at or below the ${hardFloorPercent}% usage floor: ${listed}. Stop and ask the user before continuing. Do not retry without routingRole or override with an explicit target.`;
}

/** The pick `orchestrator_capabilities` reports for a `routingRole` (new-thread dispatch mode for `implementer-*`). */
export function routingChoice(
  role: AgentRoutingRole,
  context: AgentRoutingContext,
  mixedReview?: AgentRoutingMixedReview,
): AgentRoutingChoice {
  const { route, hardFloorPercent } = routeAgentRole(role, context, true, mixedReview);
  if (route.type === "no_route") {
    return { role, error: noRouteMessage(role, route, hardFloorPercent) };
  }
  const { providerInstanceId, model, options } = route.chosen;
  return {
    ...routingReport(role, route),
    providerInstanceId: ProviderInstanceId.make(providerInstanceId),
    model,
    ...(options === undefined ? {} : { options }),
  };
}

/**
 * The target `delegate_task` runs for a `routingRole`. A target that names a provider or model
 * wins; otherwise options it gives override the routed ones by id, and `[]` clears them.
 */
export function routedDelegationTarget(
  role: AgentRoutingRole,
  target: OrchestratorMcpTarget | undefined,
  context: AgentRoutingContext,
  mixedReview?: AgentRoutingMixedReview,
):
  | { readonly target: OrchestratorMcpTarget | undefined; readonly routing: AgentRoutingReport }
  | { readonly error: string } {
  if (
    target?.providerInstanceId !== undefined ||
    target?.driverKind !== undefined ||
    target?.model !== undefined
  ) {
    return { target, routing: { role, reason: "explicit_target" } };
  }
  const { route, hardFloorPercent } = routeAgentRole(role, context, false, mixedReview);
  if (route.type === "no_route") return { error: noRouteMessage(role, route, hardFloorPercent) };
  const given = target?.options;
  const routed = route.chosen.options ?? [];
  const options =
    given === undefined
      ? routed
      : given.length === 0
        ? given
        : [...routed.filter(({ id }) => !given.some((option) => option.id === id)), ...given];
  return {
    target: {
      ...target,
      providerInstanceId: ProviderInstanceId.make(route.chosen.providerInstanceId),
      model: route.chosen.model,
      ...(options.length === 0 && given === undefined ? {} : { options }),
    },
    routing: routingReport(role, route),
  };
}
