/**
 * AntigravityCliDriver runs the user's installed, signed-in `agy` binary.
 * agy owns its login and conversation history, so T3 Code has no sign-in
 * flow and continuation identity uses the default instance grouping.
 *
 * @module provider-antigravity-cli/server/driver
 */
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  type ServerProviderSkill,
} from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { AntigravityCliSettings } from "../settings.ts";
import { ANTIGRAVITY_CLI_PROVIDER } from "./cliCommands.ts";
import { DEFAULT_AGY_CLI_COMMAND_NAMES, buildAgyCliCommandNames } from "./protocol.ts";
import { discoverAgySkills, discoverAgySkillsFromCli } from "./skills.ts";
import {
  buildInitialAntigravityCliSnapshot,
  checkAntigravityCliStatus,
  checkAntigravityCliUsageLimits,
} from "./status.ts";

const DRIVER = ANTIGRAVITY_CLI_PROVIDER;
const decodeSettings = Schema.decodeSync(AntigravityCliSettings);
const MAX_CACHED_SKILL_CWDS = 32;
const MAINTENANCE_CAPABILITIES = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER,
  packageName: null,
});

function mergeAgySkills(
  primary: ReadonlyArray<ServerProviderSkill>,
  secondary: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ServerProviderSkill> {
  const byName = new Map<string, ServerProviderSkill>();
  for (const skill of primary) byName.set(skill.name, skill);
  for (const skill of secondary) {
    if (!byName.has(skill.name)) byName.set(skill.name, skill);
  }
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

export type AntigravityCliDriverBaseEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | ProviderHost.ProviderHost;

export interface AntigravityCliDriverAdapterFactoryInput {
  readonly instanceId: ProviderInstanceId;
  readonly settings: AntigravityCliSettings;
  readonly processEnvironment: NodeJS.ProcessEnv;
  readonly snapshot: ManagedServerProvider;
  readonly discoverTurnSkills: (cwd: string) => Effect.Effect<ReadonlyArray<ServerProviderSkill>>;
  readonly cliCommandNames: Effect.Effect<ReadonlySet<string>>;
  readonly onUsageLimits: ManagedServerProvider["applyUsageLimits"];
}

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Antigravity CLI instances do not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export function makeAntigravityCliDriver<R = never>(options: {
  readonly makeOrchestrationAdapter: (
    input: AntigravityCliDriverAdapterFactoryInput,
  ) => Effect.Effect<
    ProviderAdapter.ProviderAdapter["Service"],
    ProviderDriverError,
    AntigravityCliDriverBaseEnv | R | Scope.Scope
  >;
}): ProviderDriver<AntigravityCliSettings, AntigravityCliDriverBaseEnv | R> {
  return {
    driverKind: DRIVER,
    metadata: { displayName: "Antigravity CLI", supportsMultipleInstances: true },
    configSchema: AntigravityCliSettings,
    defaultConfig: () => decodeSettings({}),
    create: Effect.fn("AntigravityCliDriver.create")(function* ({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config,
    }) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const processEnvironment = yield* withVendorCliInstallPath(
        yield* mergeProviderInstanceEnvironment(environment),
      );
      const settings = { ...config, enabled } satisfies AntigravityCliSettings;
      const cliCommandNamesRef = yield* Ref.make(DEFAULT_AGY_CLI_COMMAND_NAMES);
      const cachedCliSkillsByCwd = new Map<
        string,
        { readonly skills: ReadonlyArray<ServerProviderSkill>; readonly expiresAtMs: number }
      >();
      const pendingSlashCommandCwds = new Set<string>();
      const workspaceRescansQueue = yield* Effect.acquireRelease(
        Queue.unbounded<string>(),
        Queue.shutdown,
      );
      const canonicalCwdKey = (cwd: string) =>
        fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
      const rememberPendingCwd = (cwd: string) => {
        pendingSlashCommandCwds.delete(cwd);
        pendingSlashCommandCwds.add(cwd);
        while (pendingSlashCommandCwds.size > MAX_CACHED_SKILL_CWDS) {
          const oldest = pendingSlashCommandCwds.values().next().value;
          if (oldest === undefined) break;
          pendingSlashCommandCwds.delete(oldest);
        }
      };
      const rememberCliSkills = (
        key: string,
        skills: ReadonlyArray<ServerProviderSkill>,
        nowMs: number,
      ) => {
        const builtinSkills = skills.filter((skill) => skill.scope === "system");
        cachedCliSkillsByCwd.delete(key);
        cachedCliSkillsByCwd.set(key, {
          skills: builtinSkills,
          expiresAtMs: nowMs + PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
        });
        while (cachedCliSkillsByCwd.size > MAX_CACHED_SKILL_CWDS) {
          const oldest = cachedCliSkillsByCwd.keys().next().value;
          if (oldest === undefined) break;
          cachedCliSkillsByCwd.delete(oldest);
        }
      };
      const readCachedCliSkills = (key: string, nowMs: number) => {
        const entry = cachedCliSkillsByCwd.get(key);
        if (entry === undefined) return undefined;
        if (nowMs >= entry.expiresAtMs) {
          cachedCliSkillsByCwd.delete(key);
          return undefined;
        }
        return entry.skills;
      };
      const discoverFilesystemSkills = (cwd: string) =>
        discoverAgySkills(cwd, processEnvironment).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      const discoverSnapshotSkills = Effect.fn("AntigravityCliDriver.discoverSnapshotSkills")(
        function* (cwd: string) {
          const key = yield* canonicalCwdKey(cwd);
          const cliSkills = yield* discoverAgySkillsFromCli({
            binaryPath: settings.binaryPath,
            cwd,
            environment: processEnvironment,
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
          if (cliSkills !== undefined) {
            const nowMs = yield* Clock.currentTimeMillis;
            rememberCliSkills(key, cliSkills, nowMs);
            return cliSkills;
          }
          return yield* discoverFilesystemSkills(cwd);
        },
      );
      const discoverTurnSkills = Effect.fn("AntigravityCliDriver.discoverTurnSkills")(function* (
        cwd: string,
      ) {
        const nowMs = yield* Clock.currentTimeMillis;
        const [fresh, key] = yield* Effect.all([
          discoverFilesystemSkills(cwd),
          canonicalCwdKey(cwd),
        ]);
        const cached = readCachedCliSkills(key, nowMs);
        return cached === undefined ? fresh : mergeAgySkills(fresh, cached);
      });
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER,
        instanceId,
      });
      const stampIdentity = withInstanceIdentity({
        instanceId,
        driverKind: DRIVER,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });

      const snapshotSettings = yield* makeProviderSnapshotSettingsSource(settings);
      const snapshot = yield* makeManagedServerProvider<
        ProviderSnapshotSettings<AntigravityCliSettings>
      >({
        resolveMaintenance: () => Effect.succeed(MAINTENANCE_CAPABILITIES),
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: (current) =>
          buildInitialAntigravityCliSnapshot(current.provider).pipe(Effect.map(stampIdentity)),
        checkProvider: checkAntigravityCliStatus(settings, processEnvironment, {
          onHelpCommands: (commands) =>
            Ref.set(cliCommandNamesRef, buildAgyCliCommandNames(commands)),
        }).pipe(
          Effect.map(stampIdentity),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
        checkUsageLimits: checkAntigravityCliUsageLimits(settings, processEnvironment).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Failed to build the Antigravity CLI snapshot.",
              cause,
            }),
        ),
      );

      yield* snapshot.streamChanges.pipe(
        Stream.runForEach((next) =>
          next.status !== "ready" || pendingSlashCommandCwds.size === 0
            ? Effect.void
            : Effect.suspend(() => {
                const pending = [...pendingSlashCommandCwds];
                pendingSlashCommandCwds.clear();
                return Queue.offerAll(workspaceRescansQueue, pending).pipe(Effect.asVoid);
              }),
        ),
        Effect.ignore,
        Effect.forkScoped,
      );

      const orchestrationAdapter = yield* options.makeOrchestrationAdapter({
        instanceId,
        settings,
        processEnvironment,
        snapshot,
        discoverTurnSkills,
        cliCommandNames: Ref.get(cliCommandNamesRef),
        onUsageLimits: snapshot.applyUsageLimits,
      });

      return {
        instanceId,
        driverKind: DRIVER,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        workspaceRescans: Stream.fromQueue(workspaceRescansQueue),
        invalidateCaches: Effect.sync(() => {
          cachedCliSkillsByCwd.clear();
        }),
        snapshotForCwd: (cwd: string) =>
          enabled
            ? Effect.all([snapshot.getSnapshot, discoverSnapshotSkills(cwd)]).pipe(
                Effect.map(([machineSnapshot, skills]) => {
                  const slashCommandsPending = machineSnapshot.status !== "ready";
                  if (slashCommandsPending) rememberPendingCwd(cwd);
                  else pendingSlashCommandCwds.delete(cwd);
                  return {
                    ...machineSnapshot,
                    skills,
                    slashCommandsPending,
                  };
                }),
              )
            : snapshot.getSnapshot,
        orchestrationAdapter,
        textGeneration: unsupportedTextGeneration,
      } satisfies ProviderInstance;
    }),
  };
}
