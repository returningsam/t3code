import * as NodeAssert from "node:assert/strict";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  cleanOfferedAtom,
  cleanSettingsAvailable,
  coordinateOfferedAtom,
  coordinateSettingsAvailable,
  implementOfferedAtom,
  playbookSettingsAvailable,
  reviewOfferedAtom,
  screenshotsOfferedAtom,
  screenshotsSettingsAvailable,
} from "./playbooks";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

vi.mock("./presentation", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  return {
    environmentPresentations: {
      serverConfigsAtom: ReactivityAtom.make(
        new Map<EnvironmentId, Pick<ServerConfig, "environment" | "settings">>(),
      ),
    },
  };
});

vi.mock("./server", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const permission = ReactivityAtom.make(true);
  return {
    serverEnvironment: {
      preparePlaybook: {
        permissionAtom: () => permission,
      },
    },
  };
});

const ENV_ID = EnvironmentId.make("env-1");

function makeConfig(overrides?: {
  readonly playbooksCapability?: boolean;
  readonly screenshotsCapability?: boolean;
  readonly coordinateCapability?: boolean;
  readonly cleanCapability?: boolean;
  readonly worktreeWorkflowEnabled?: boolean;
  readonly workflowsEnabled?: boolean;
  readonly implementEnabled?: boolean;
  readonly reviewEnabled?: boolean;
  readonly screenshotsEnabled?: boolean;
  readonly coordinateEnabled?: boolean;
}): Pick<ServerConfig, "environment" | "settings"> {
  return {
    environment: {
      environmentId: ENV_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {
        repositoryIdentity: true,
        ...(overrides?.playbooksCapability === false ? {} : { playbooks: true }),
        ...(overrides?.screenshotsCapability === false ? {} : { screenshots: true }),
        ...(overrides?.coordinateCapability === false ? {} : { coordinate: true }),
        ...(overrides?.cleanCapability === false ? {} : { clean: true }),
      },
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      worktreeWorkflowEnabled: overrides?.worktreeWorkflowEnabled ?? true,
      workflowsEnabled: overrides?.workflowsEnabled ?? false,
      playbooks: {
        ...DEFAULT_SERVER_SETTINGS.playbooks,
        implement: {
          ...DEFAULT_SERVER_SETTINGS.playbooks.implement,
          enabled: overrides?.implementEnabled ?? true,
        },
        review: {
          ...DEFAULT_SERVER_SETTINGS.playbooks.review,
          enabled: overrides?.reviewEnabled ?? true,
        },
        screenshots: {
          ...DEFAULT_SERVER_SETTINGS.playbooks.screenshots,
          enabled: overrides?.screenshotsEnabled ?? true,
        },
        coordinate: {
          ...DEFAULT_SERVER_SETTINGS.playbooks.coordinate,
          enabled: overrides?.coordinateEnabled ?? true,
        },
      },
    },
  };
}

describe("playbooks state", () => {
  it("hides playbook settings and composer offerings while worktreeWorkflowEnabled is off", () => {
    const registry = AtomRegistry.make();
    const serverConfigsAtom = environmentPresentations.serverConfigsAtom;
    const permissionAtom = serverEnvironment.preparePlaybook.permissionAtom(ENV_ID);
    NodeAssert.ok(Atom.isWritable(serverConfigsAtom));
    NodeAssert.ok(Atom.isWritable(permissionAtom));

    const offConfig = makeConfig({ worktreeWorkflowEnabled: false });

    expect(playbookSettingsAvailable(offConfig)).toBe(false);
    expect(playbookSettingsAvailable(makeConfig({ playbooksCapability: false }))).toBe(false);
    expect(playbookSettingsAvailable(makeConfig())).toBe(true);
    expect(screenshotsSettingsAvailable(offConfig)).toBe(false);
    expect(screenshotsSettingsAvailable(makeConfig({ screenshotsCapability: false }))).toBe(false);
    expect(screenshotsSettingsAvailable(makeConfig())).toBe(true);
    expect(coordinateSettingsAvailable(offConfig)).toBe(false);
    expect(coordinateSettingsAvailable(makeConfig({ coordinateCapability: false }))).toBe(false);
    expect(coordinateSettingsAvailable(makeConfig({ workflowsEnabled: false }))).toBe(true);
    expect(cleanSettingsAvailable(offConfig)).toBe(false);
    expect(cleanSettingsAvailable(makeConfig({ cleanCapability: false }))).toBe(false);
    expect(cleanSettingsAvailable(makeConfig())).toBe(true);

    registry.set(serverConfigsAtom, new Map([[ENV_ID, offConfig]]));
    registry.set(permissionAtom, true);
    expect(registry.get(implementOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(reviewOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(screenshotsOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(coordinateOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(cleanOfferedAtom(ENV_ID))).toBe(false);
  });

  it("gates each playbook independently by capability, switch, and permission", () => {
    const registry = AtomRegistry.make();
    const serverConfigsAtom = environmentPresentations.serverConfigsAtom;
    const permissionAtom = serverEnvironment.preparePlaybook.permissionAtom(ENV_ID);
    NodeAssert.ok(Atom.isWritable(serverConfigsAtom));
    NodeAssert.ok(Atom.isWritable(permissionAtom));

    registry.set(
      serverConfigsAtom,
      new Map([
        [
          ENV_ID,
          makeConfig({
            reviewEnabled: false,
            screenshotsCapability: false,
            coordinateCapability: false,
            cleanCapability: false,
          }),
        ],
      ]),
    );
    registry.set(permissionAtom, true);

    expect(registry.get(implementOfferedAtom(ENV_ID))).toBe(true);
    expect(registry.get(reviewOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(screenshotsOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(coordinateOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(cleanOfferedAtom(ENV_ID))).toBe(false);

    registry.set(
      serverConfigsAtom,
      new Map([[ENV_ID, makeConfig({ screenshotsEnabled: false, coordinateEnabled: false })]]),
    );
    expect(registry.get(reviewOfferedAtom(ENV_ID))).toBe(true);
    expect(registry.get(screenshotsOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(coordinateOfferedAtom(ENV_ID))).toBe(false);

    registry.set(serverConfigsAtom, new Map([[ENV_ID, makeConfig({ workflowsEnabled: false })]]));
    expect(registry.get(screenshotsOfferedAtom(ENV_ID))).toBe(true);
    expect(registry.get(coordinateOfferedAtom(ENV_ID))).toBe(true);
    expect(registry.get(cleanOfferedAtom(ENV_ID))).toBe(true);

    registry.set(permissionAtom, false);
    expect(registry.get(implementOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(reviewOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(screenshotsOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(coordinateOfferedAtom(ENV_ID))).toBe(false);
    expect(registry.get(cleanOfferedAtom(ENV_ID))).toBe(false);
  });
});
