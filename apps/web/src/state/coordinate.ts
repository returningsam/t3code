import { coordinateAvailable, type EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

type CoordinateServerConfig = Pick<ServerConfig, "environment" | "settings">;

/** Whether a machine shows Coordinate settings under Labs -> Worktree workflow. */
export const coordinateSettingsAvailable = (
  config: CoordinateServerConfig | null | undefined,
): config is CoordinateServerConfig =>
  config?.environment.capabilities.workflowsStart === true &&
  config.settings.worktreeWorkflowEnabled === true;

/** Whether the composer offers Coordinate on a machine. */
const coordinateOffered = (config: CoordinateServerConfig | null | undefined): boolean =>
  coordinateSettingsAvailable(config) && coordinateAvailable(config.settings);

/** Whether `environmentId` offers Coordinate and this client may start it there. */
export const coordinateOfferedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      coordinateOffered(get(environmentPresentations.serverConfigsAtom).get(environmentId)) &&
      get(serverEnvironment.startWorkflowRun.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`coordinate:offered:${environmentId}`)),
);
