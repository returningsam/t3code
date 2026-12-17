import { resolveAgentRoutingPolicy } from "@t3tools/agent-routing/policy";
import {
  resolveAgentRoute,
  routingModelOptions,
  type AgentRoute,
} from "@t3tools/agent-routing/resolve";
import {
  type AgentRoutingChoice,
  type AgentRoutingReport,
  type AgentRoutingRole,
  isProviderAvailable,
  type ModelSelection,
  type OrchestratorMcpProviderCapability,
  type OrchestratorMcpTarget,
  type ProjectId,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  isUsageWindowActive,
  remainingPercent,
  sortUsageWindows,
} from "@t3tools/shared/usageLimits";

export function withWorkspaceModels(
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ReadonlyArray<ServerProvider> {
  return cwd === undefined
    ? providers
    : providers.map((provider) => {
        const models = provider.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === cwd,
        )?.models;
        return models === undefined ? provider : { ...provider, models };
      });
}

export function activeCapabilityUsage(
  provider: ServerProvider,
  now: number,
): OrchestratorMcpProviderCapability["usage"] {
  if (provider.usageLimits === undefined || provider.usageLimits.windows.length === 0) {
    return undefined;
  }
  const windows = sortUsageWindows(provider.driver, provider.usageLimits.windows)
    .filter((window) => isUsageWindowActive(window, now))
    .map((window) => ({
      id: window.id,
      label: window.label,
      kind: window.kind,
      leftPercent: window.usedPercent >= 100 ? 0 : Math.max(1, remainingPercent(window)),
      ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
      ...(window.windowDurationMins === undefined
        ? {}
        : { windowDurationMins: window.windowDurationMins }),
      ...(window.modelIds === undefined ? {} : { modelIds: [...window.modelIds] }),
      ...(window.providerIds === undefined ? {} : { providerIds: [...window.providerIds] }),
    }));
  if (windows.length === 0) return undefined;
  return { checkedAt: provider.usageLimits.checkedAt, windows };
}

export function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

/** What routing reads on this server: providers, the caller, and usage while agents may see it. */
export interface AgentRoutingContext {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly parent:
    | { readonly projectId: ProjectId; readonly modelSelection: ModelSelection }
    | undefined;
  /** Used for project-level provider enablement when no parent thread is present (e.g. workflows). */
  readonly projectId?: ProjectId | undefined;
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

function routeAgentRole(role: AgentRoutingRole, context: AgentRoutingContext): AgentRoute {
  const { parent, settings } = context;
  const projectId = parent?.projectId ?? context.projectId;
  const caller = parent?.modelSelection;
  return resolveAgentRoute({
    role,
    policy: resolveAgentRoutingPolicy(settings.agentRouting),
    providers: context.providers.map((provider) => ({
      providerInstanceId: provider.instanceId,
      driverKind: provider.driver,
      eligible:
        (projectId === undefined ||
          resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)) &&
        context.constraintsOf(provider).length === 0,
      models: provider.models.map((model) => ({
        id: model.slug,
        options: routingModelOptions(model.capabilities?.optionDescriptors),
      })),
      usage: context.usageOf?.(provider),
    })),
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
  });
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

function noRouteMessage(role: AgentRoutingRole, route: Unrouted) {
  const next = "Ask the user, or pass target.providerInstanceId and model.";
  if (route.candidates.length === 0) {
    return `No provider in the ${role} routing policy can run a child task here. ${next}`;
  }
  const listed = route.candidates
    .map(({ providerInstanceId, model, leftPercent }) =>
      leftPercent === undefined
        ? `${providerInstanceId} ${model}`
        : `${providerInstanceId} ${model} (${leftPercent}% left)`,
    )
    .join(", ");
  return `Every ${role} candidate is at or under the routing usage floor: ${listed}. ${next}`;
}

/** The pick `orchestrator_capabilities` reports for a `routingRole`. */
export function routingChoice(
  role: AgentRoutingRole,
  context: AgentRoutingContext,
): AgentRoutingChoice {
  const route = routeAgentRole(role, context);
  if (route.type === "no_route") return { role, error: noRouteMessage(role, route) };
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
  const route = routeAgentRole(role, context);
  if (route.type === "no_route") return { error: noRouteMessage(role, route) };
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
