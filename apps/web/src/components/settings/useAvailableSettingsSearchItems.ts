import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts";

import { usePrimaryCloudLinkState } from "~/cloud/cloudLinkState";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { isElectron } from "~/env";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { desktopWslStateAtom } from "~/state/desktopWslState";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { usePeerLinkHosts } from "~/state/peerLinks";
import {
  cleanSettingsAvailable,
  coordinateSettingsAvailable,
  playbookSettingsAvailable,
  screenshotsSettingsAvailable,
} from "~/state/playbooks";
import { hasMcpFailuresAtom } from "~/state/presentation";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { isWslSettingsRowVisible } from "./ConnectionsSettings.logic";
import { isProviderSettingsEnvironmentAvailable } from "./ProviderSettingsPanel.logic";
import {
  filterAvailableSettingsSearchItems,
  getThreadAutoSettlementSearchAvailability,
} from "./settingsSearch";

/** Any environment whose server enables secret providers; gates the Secrets page, nav and search. */
export function useHasSecretProvidersEnvironment() {
  const { environments } = useEnvironments();
  return environments.some((environment) =>
    hasFeatureFlag(environment.serverConfig, "secretProviders"),
  );
}

/** Keep Tools reachable after removal so the user can turn an agent's server back on. */
export function useHasMcpGatewayEnvironment() {
  const { environments } = useEnvironments();
  const hasFailures = useAtomValue(hasMcpFailuresAtom);
  return (
    hasFailures ||
    environments.some(
      ({ serverConfig }) =>
        serverConfig !== null &&
        (serverConfig.settings.mcpGatewayEnabled ||
          serverConfig.settings.disabledAgentMcpServers.length > 0 ||
          Object.keys(serverConfig.settings.mcpServers).length > 0),
    )
  );
}

/** Any environment with the Labs worktree workflow on; gates its settings and search entries. */
function useHasWorktreeWorkflowEnvironment() {
  const { environments } = useEnvironments();
  return environments.some(
    (environment) => environment.serverConfig?.settings.worktreeWorkflowEnabled === true,
  );
}

export function useAvailableSettingsSearchItems() {
  const { environments } = useEnvironments();
  // Explicit booleans keep flags out of the filter cache so environment updates do not rebuild the list.
  const hasEnvironment =
    environments.some((environment) => environment.serverConfig !== null) === true;
  const hasProviderSettingsEnvironment =
    environments.some((environment) =>
      isProviderSettingsEnvironmentAvailable({
        connectionPhase: environment.connection.phase,
        hasServerConfig: environment.serverConfig !== null,
      }),
    ) === true;
  // Any machine that offers it; the row then shows for a settings scope where all selected ones do.
  const hasFastWorktreeCheckoutEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout === true,
    ) === true;
  const hasAgentFeedbackEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.agentFeedback === true,
    ) === true;
  const hasPlaybooksEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        playbookSettingsAvailable(environment.serverConfig),
    ) === true;
  const hasScreenshotsEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        screenshotsSettingsAvailable(environment.serverConfig),
    ) === true;
  const hasCoordinateEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        coordinateSettingsAvailable(environment.serverConfig),
    ) === true;
  const hasCleanEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        cleanSettingsAvailable(environment.serverConfig),
    ) === true;
  const hasHeavyQueueEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.heavyQueue === true &&
        environment.serverConfig.settings.worktreeWorkflowEnabled === true,
    ) === true;
  const hasPlaybookSkillsEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.playbookSkills === true &&
        environment.serverConfig.settings.worktreeWorkflowEnabled === true,
    ) === true;
  const hasContainerLayoutConvertEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.containerLayoutConvert === true &&
        environment.serverConfig.settings.worktreeWorkflowEnabled === true,
    ) === true;
  const hasTextGeneratorsEnvironment =
    environments.some(
      (environment) =>
        environment.serverConfig !== null &&
        environment.serverConfig.managedPolicy?.limits?.providers?.allowedDrivers === undefined,
    ) === true;
  const hasSecretProvidersEnvironment = useHasSecretProvidersEnvironment();
  const hasMcpGatewayEnvironment = useHasMcpGatewayEnvironment();
  const hasWorktreeWorkflowEnvironment = useHasWorktreeWorkflowEnvironment();
  const hasThreadAutoSettlement =
    getThreadAutoSettlementSearchAvailability(environments).eligibleEnvironmentIds.length > 0;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const canMaintain = useEnvironmentScope(primaryEnvironmentId, AuthEnvironmentMaintainScope);
  const hasPeerLinkHost = usePeerLinkHosts().length > 0;
  const cloudLinkState = usePrimaryCloudLinkState().data;
  // Same fallback as the Connections row: older servers imply a tunnel from `linked`.
  const managedTunnelActive =
    cloudLinkState?.linkRevoked !== true &&
    (cloudLinkState?.managedTunnelActive ?? cloudLinkState?.linked ?? false) === true;
  const localEnvironmentDisabled = isLocalEnvironmentDisabled() === true;
  const canManageLocalBackend = !localEnvironmentDisabled && canMaintain;
  const desktopWsl = useEnvironmentQuery(
    isElectron && canManageLocalBackend ? desktopWslStateAtom : null,
    useMessages(),
  );
  const cloudPublicConfig = hasCloudPublicConfig() === true;
  const wslSettingsRowVisible =
    isWslSettingsRowVisible({ state: desktopWsl.data, error: desktopWsl.error }) === true;

  return filterAvailableSettingsSearchItems({
    localEnvironmentDisabled,
    hasCloudPublicConfig: cloudPublicConfig,
    hasEnvironment,
    hasProviderSettingsEnvironment,
    canManageLocalBackend,
    isWslSettingsRowVisible: wslSettingsRowVisible,
    hasThreadAutoSettlement,
    managedTunnelActive,
    hasPeerLinkHost,
    hasFastWorktreeCheckoutEnvironment,
    hasAgentFeedbackEnvironment,
    hasTextGeneratorsEnvironment,
    hasPrimaryEnvironment: primaryEnvironmentId !== null,
    hasSecretProvidersEnvironment,
    hasMcpGatewayEnvironment,
    hasPlaybooksEnvironment,
    hasScreenshotsEnvironment,
    hasCoordinateEnvironment,
    hasCleanEnvironment,
    hasHeavyQueueEnvironment,
    hasPlaybookSkillsEnvironment,
    hasContainerLayoutConvertEnvironment,
    hasWorktreeWorkflowEnvironment,
  });
}
