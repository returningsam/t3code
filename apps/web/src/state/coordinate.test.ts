import * as NodeAssert from "node:assert/strict";

import { DEFAULT_SERVER_SETTINGS, EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { coordinateOfferedAtom, coordinateSettingsAvailable } from "./coordinate";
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
      startWorkflowRun: {
        permissionAtom: () => permission,
      },
    },
  };
});

const ENV_ID = EnvironmentId.make("env-1");

function makeConfig(overrides?: {
  readonly workflowsStartCapability?: boolean;
  readonly worktreeWorkflowEnabled?: boolean;
  readonly workflowsEnabled?: boolean;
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
        ...(overrides?.workflowsStartCapability === false ? {} : { workflowsStart: true }),
      },
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      worktreeWorkflowEnabled: overrides?.worktreeWorkflowEnabled ?? true,
      workflowsEnabled: overrides?.workflowsEnabled ?? true,
      coordinate: {
        ...DEFAULT_SERVER_SETTINGS.coordinate,
        enabled: overrides?.coordinateEnabled ?? true,
      },
    },
  };
}

describe("coordinate state", () => {
  it("shows settings only when worktreeWorkflowEnabled and workflowsStart capability are present", () => {
    expect(coordinateSettingsAvailable(null)).toBe(false);
    expect(coordinateSettingsAvailable(makeConfig({ worktreeWorkflowEnabled: false }))).toBe(false);
    expect(coordinateSettingsAvailable(makeConfig({ workflowsEnabled: false }))).toBe(true);
    expect(coordinateSettingsAvailable(makeConfig({ workflowsStartCapability: false }))).toBe(
      false,
    );
    expect(coordinateSettingsAvailable(makeConfig())).toBe(true);
  });

  it("offers Coordinate in the composer only when every gate and permission holds", () => {
    const registry = AtomRegistry.make();
    const serverConfigsAtom = environmentPresentations.serverConfigsAtom;
    const permissionAtom = serverEnvironment.startWorkflowRun.permissionAtom(ENV_ID);
    NodeAssert.ok(Atom.isWritable(serverConfigsAtom));
    NodeAssert.ok(Atom.isWritable(permissionAtom));

    registry.set(permissionAtom, true);
    registry.set(serverConfigsAtom, new Map([[ENV_ID, makeConfig()]]));
    expect(registry.get(coordinateOfferedAtom(ENV_ID))).toBe(true);

    const offCases = [
      makeConfig({ worktreeWorkflowEnabled: false }),
      makeConfig({ workflowsEnabled: false }),
      makeConfig({ coordinateEnabled: false }),
      makeConfig({ workflowsStartCapability: false }),
    ];
    for (const config of offCases) {
      registry.set(serverConfigsAtom, new Map([[ENV_ID, config]]));
      expect(registry.get(coordinateOfferedAtom(ENV_ID))).toBe(false);
    }

    registry.set(serverConfigsAtom, new Map([[ENV_ID, makeConfig()]]));
    registry.set(permissionAtom, false);
    expect(registry.get(coordinateOfferedAtom(ENV_ID))).toBe(false);
  });
});
