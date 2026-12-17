import { type EnvironmentId, implementAvailable, type ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

type PlaybookServerConfig = Pick<ServerConfig, "environment" | "settings">;

/** Whether a machine shows its playbook settings: it serves playbooks and has the Labs worktree workflow on. */
export const playbookSettingsAvailable = (
  config: PlaybookServerConfig | null | undefined,
): config is PlaybookServerConfig =>
  config?.environment.capabilities.playbooks === true && config.settings.worktreeWorkflowEnabled;

/** Whether the composer offers Implement on a machine. */
const implementOffered = (config: PlaybookServerConfig | null | undefined): boolean =>
  playbookSettingsAvailable(config) && implementAvailable(config.settings);

/** Whether `environmentId` offers Implement and this client may start it there. */
export const implementOfferedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      implementOffered(get(environmentPresentations.serverConfigsAtom).get(environmentId)) &&
      get(serverEnvironment.preparePlaybook.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`playbooks:implement-offered:${environmentId}`)),
);
