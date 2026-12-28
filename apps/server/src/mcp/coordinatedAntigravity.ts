import { isCoordinatedAntigravityInstance } from "@t3tools/agent-routing/resolve";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { resolveAntigravityAutoModeEscalations } from "@t3tools/provider-antigravity-cli/settings";

/** An `antigravityCli` instance's resolved Auto escalation setting; undefined for other drivers. */
export function instanceAutoModeEscalations(
  settings: Pick<ServerSettings, "providerInstances">,
  provider: Pick<ServerProvider, "driver" | "instanceId">,
) {
  if (provider.driver !== "antigravityCli") return undefined;
  const entry = Object.hasOwn(settings.providerInstances, provider.instanceId)
    ? settings.providerInstances[provider.instanceId]
    : undefined;
  return resolveAntigravityAutoModeEscalations(entry?.config);
}

const asRoutingProvider = (
  settings: Pick<ServerSettings, "providerInstances">,
  provider: ServerProvider,
) => ({
  driverKind: provider.driver,
  providerInstanceId: provider.instanceId,
  displayName: provider.displayName,
  autoModeEscalations: instanceAutoModeEscalations(settings, provider),
});

const listsModel = (provider: ServerProvider, model: string) =>
  provider.models.some(
    (candidate) =>
      candidate.slug === model ||
      candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/**
 * An agent picked an Antigravity CLI instance that asks about escalations for a thread it starts
 * or switches. With the worktree workflow on, returns the same model on a signed-in "Deny and
 * continue" instance that lists it, with a note for the caller, or undefined to keep the pick.
 */
export function coordinatedAntigravityLaunch(input: {
  readonly settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "worktreeWorkflowEnabled"
  >;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
}): { readonly modelSelection: ModelSelection; readonly note: string } | undefined {
  const { settings, modelSelection } = input;
  if (!settings.worktreeWorkflowEnabled) return undefined;
  const requested = input.providers.find(
    (provider) => provider.instanceId === modelSelection.instanceId,
  );
  if (
    requested === undefined ||
    requested.driver !== "antigravityCli" ||
    instanceAutoModeEscalations(settings, requested) !== "ask"
  ) {
    return undefined;
  }
  const candidates = input.providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.auth.status !== "unauthenticated" &&
      (provider.status === "ready" || provider.status === "warning") &&
      isCoordinatedAntigravityInstance(asRoutingProvider(settings, provider)) &&
      provider.instanceId !== requested.instanceId &&
      resolveProjectProviderInstanceEnabled(settings, input.projectId, provider.instanceId) &&
      listsModel(provider, modelSelection.model),
  );
  // An unconfigured default instance also resolves to "deny"; a separate one is the deliberate pick.
  const deny =
    candidates.find((provider) => provider.instanceId !== "antigravityCli") ?? candidates[0];
  if (deny === undefined) return undefined;
  const name = (provider: ServerProvider) =>
    provider.displayName === undefined
      ? provider.instanceId
      : `${provider.displayName} (${provider.instanceId})`;
  return {
    modelSelection: { ...modelSelection, instanceId: deny.instanceId },
    note: `Uses ${name(deny)} instead of ${name(requested)}. A thread an agent starts or switches runs on the Antigravity CLI instance set to "Deny and continue", so a declined command comes back to the agent instead of waiting for the user's approval.`,
  };
}
