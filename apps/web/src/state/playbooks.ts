import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { playbookAvailable, type PlaybookId } from "@t3tools/contracts/playbooks";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

type PlaybookServerConfig = Pick<ServerConfig, "environment" | "settings">;

/** Whether a machine shows its Clean settings: it advertises clean and has the Labs worktree workflow on. */
export const cleanSettingsAvailable = (
  config: PlaybookServerConfig | null | undefined,
): config is PlaybookServerConfig =>
  config?.environment.capabilities.clean === true && config.settings.worktreeWorkflowEnabled;

/** Whether a machine shows its playbook settings: it serves playbooks and has the Labs worktree workflow on. */
export const playbookSettingsAvailable = (
  config: PlaybookServerConfig | null | undefined,
): config is PlaybookServerConfig =>
  config?.environment.capabilities.playbooks === true && config.settings.worktreeWorkflowEnabled;

/** Whether a machine shows its Screenshots settings: it advertises screenshots and has the Labs worktree workflow on. */
export const screenshotsSettingsAvailable = (
  config: PlaybookServerConfig | null | undefined,
): config is PlaybookServerConfig =>
  config?.environment.capabilities.screenshots === true && config.settings.worktreeWorkflowEnabled;

/** Whether a machine shows its Coordinate settings: it advertises coordinate and has the Labs worktree workflow on. */
export const coordinateSettingsAvailable = (
  config: PlaybookServerConfig | null | undefined,
): config is PlaybookServerConfig =>
  config?.environment.capabilities.coordinate === true && config.settings.worktreeWorkflowEnabled;

/** Whether the composer offers `playbook` on a machine. */
const playbookOffered = (
  config: PlaybookServerConfig | null | undefined,
  playbook: PlaybookId,
): boolean =>
  playbookSettingsAvailable(config) &&
  (playbook !== "screenshots" || screenshotsSettingsAvailable(config)) &&
  (playbook !== "coordinate" || coordinateSettingsAvailable(config)) &&
  (playbook !== "clean" || cleanSettingsAvailable(config)) &&
  playbookAvailable(config.settings, playbook);

const makePlaybookOfferedAtom = (playbook: PlaybookId) =>
  Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        playbookOffered(
          get(environmentPresentations.serverConfigsAtom).get(environmentId),
          playbook,
        ) && get(serverEnvironment.preparePlaybook.permissionAtom(environmentId)),
    ).pipe(Atom.withLabel(`playbooks:${playbook}-offered:${environmentId}`)),
  );

/** Whether `environmentId` offers Implement and this client may start it there. */
export const implementOfferedAtom = makePlaybookOfferedAtom("implement");

/** Whether `environmentId` offers Review and this client may start it there. */
export const reviewOfferedAtom = makePlaybookOfferedAtom("review");

/** Whether `environmentId` offers Screenshots and this client may start it there. */
export const screenshotsOfferedAtom = makePlaybookOfferedAtom("screenshots");

/** Whether `environmentId` offers Coordinate and this client may start it there. */
export const coordinateOfferedAtom = makePlaybookOfferedAtom("coordinate");

/** Whether `environmentId` offers Clean and this client may start it there. */
export const cleanOfferedAtom = makePlaybookOfferedAtom("clean");
