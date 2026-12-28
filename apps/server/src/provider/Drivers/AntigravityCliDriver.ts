import {
  AGY_DEFAULT_MODEL,
  AGY_EFFORT_OPTION,
  AGY_SIGNED_OUT_MESSAGE,
  ANTIGRAVITY_CLI_PROVIDER,
  isAgySignedOutOutput,
  makeAntigravityCliDriver,
  resolveAgyEffort,
  rewriteAgySkillMentions,
  withAntigravityCliCommands,
  type AntigravityCliDriverBaseEnv,
} from "@t3tools/provider-antigravity-cli/server";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import {
  makeAntigravityAdapter,
  type AntigravityAdapterOptions,
  type AntigravityAdapterRuntimeInput,
} from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
import { isAntigravitySignInRequiredError } from "../antigravityAuthSupport.ts";
import {
  antigravityModelOptions,
  antigravityServesT3Code,
  antigravitySessionMode,
  antigravityThinkingConfig,
  applyAntigravityAcpModelSelection,
  makeAntigravityAcpRuntime,
  OPEN_MODEL_ACCESS_RELEASE,
  readAntigravityProfileMcpNames,
} from "../acp/AntigravityAcpSupport.ts";
import { T3Launcher } from "../../cli/T3Launcher.ts";
import { ContainerLayoutEnabled } from "../../vcs/ContainerLayoutEnabled.ts";
import { resolveAntigravityUserHome } from "./AntigravitySkills.ts";

const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);

const isSignedOutCause = (cause: unknown): boolean =>
  isAntigravitySignInRequiredError(cause) ||
  (cause instanceof Error && isAgySignedOutOutput(cause.message));

export type AntigravityCliDriverEnv =
  | AntigravityCliDriverBaseEnv
  | SecureRandom.SecureRandom
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers;

export const AntigravityCliDriver = makeAntigravityCliDriver<
  | SecureRandom.SecureRandom
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
>({
  makeOrchestrationAdapter: Effect.fn("AntigravityCliDriver.makeOrchestrationAdapter")(function* ({
    instanceId,
    settings,
    processEnvironment,
    snapshot,
    discoverTurnSkills,
    cliCommandNames,
    onUsageLimits,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const random = yield* SecureRandom.SecureRandom;
    const selfInvocation = yield* resolveSelfInvocation();
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();

    const userHome = resolveAntigravityUserHome(
      yield* HostProcess.Platform,
      processEnvironment,
      yield* HostProcess.HomeDirectory,
    );
    const configuredGeminiHome = processEnvironment.GEMINI_HOME?.trim();
    const profileDirectory =
      configuredGeminiHome !== undefined && path.isAbsolute(configuredGeminiHome)
        ? configuredGeminiHome
        : userHome.length > 0
          ? path.join(userHome, ".gemini")
          : undefined;
    const customModelSlugs = new Set(
      settings.customModels.map((entry) => (typeof entry === "string" ? entry : entry.slug)),
    );

    const makeRuntime = Effect.fn("AntigravityCliDriver.makeRuntime")(function* (
      input: AntigravityAdapterRuntimeInput,
    ) {
      const { processEnvironment: threadEnvironment, profileMcpLogFile, ...runtimeInput } = input;
      const mergedEnv =
        threadEnvironment === undefined
          ? processEnvironment
          : { ...processEnvironment, ...threadEnvironment };
      const profileMcpNames =
        profileDirectory === undefined
          ? []
          : yield* readAntigravityProfileMcpNames(profileDirectory).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.orElseSucceed((): ReadonlyArray<string> => []),
            );
      const logFile =
        profileMcpLogFile === undefined
          ? undefined
          : yield* fileSystem
              .makeDirectory(path.dirname(profileMcpLogFile), { recursive: true })
              .pipe(
                Effect.as(profileMcpLogFile),
                Effect.orElseSucceed(() => undefined),
              );
      const spawn = {
        command: settings.binaryPath,
        args: ["acp", "--stdio", ...(logFile === undefined ? [] : ["--log-file", logFile])],
        cwd: runtimeInput.cwd,
        env: mergedEnv,
        extendEnv: false as const,
      };
      const runtime = yield* makeAntigravityAcpRuntime({
        ...runtimeInput,
        authenticateEagerly: false,
        authenticateOnAuthRequired: false,
        childProcessSpawner: spawner,
        spawn,
        profileMcpNames,
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));

      const startCompatible = Effect.fn("AntigravityCliDriver.startCompatible")(
        function* () {
          const version = (yield* runtime.initialize()).agentInfo?.version;
          if (version && !antigravityServesT3Code(version)) {
            const refused = new ProviderSetupError({
              instanceId,
              operation: "runtime",
              detail: `Antigravity CLI ${version} does not support ACP for T3 Code. Update agy to ${OPEN_MODEL_ACCESS_RELEASE.join(".")} or newer, then retry.`,
            });
            return yield* new AcpErrors.AcpTransportError({
              detail: refused.detail,
              cause: refused,
            });
          }
          return yield* runtime.start();
        },
        Effect.mapError((cause) =>
          isSignedOutCause(cause)
            ? new AcpErrors.AcpRequestError({
                code: -32000,
                errorMessage: AGY_SIGNED_OUT_MESSAGE,
                cause,
              })
            : cause,
        ),
      );

      return {
        ...runtime,
        setMode: (modeId: string) =>
          runtime.getModeState.pipe(
            Effect.flatMap((modeState) =>
              runtime.setMode(antigravitySessionMode(modeId, modeState)),
            ),
          ),
        start: startCompatible,
      };
    });

    const applyModelSelection: NonNullable<AntigravityAdapterOptions["applyModelSelection"]> =
      Effect.fn("AntigravityCliDriver.applyModelSelection")(function* ({
        runtime,
        startResult,
        modelSelection,
      }) {
        const configOptions = yield* runtime.getConfigOptions;
        const modelConfig = configOptions.find((option) => option.id === "model");
        const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
        if (modelSelection.model === AGY_DEFAULT_MODEL) {
          const initialConfigOptions = startResult.sessionSetupResult.configOptions ?? [];
          const initialModelConfig = initialConfigOptions.find((option) => option.id === "model");
          const initialModel =
            initialModelConfig?.type === "select" ? initialModelConfig.currentValue : undefined;
          const initialThinking = antigravityThinkingConfig(initialConfigOptions);
          if (initialModel !== undefined && current !== initialModel) {
            yield* runtime.setModel(initialModel);
            const updatedConfigOptions = yield* runtime.getConfigOptions;
            const thinking = antigravityThinkingConfig(updatedConfigOptions);
            if (thinking !== undefined && initialThinking?.currentValue !== undefined) {
              const thinkingValues = thinking.options.flatMap((entry) =>
                "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
              );
              if (
                thinkingValues.includes(initialThinking.currentValue) &&
                initialThinking.currentValue !== thinking.currentValue
              ) {
                yield* runtime.setConfigOption(thinking.id, initialThinking.currentValue).pipe(
                  Effect.catchIf(
                    (cause) => isAcpRequestError(cause) && cause.code === -32602,
                    (cause) =>
                      Effect.logWarning("Antigravity CLI rejected thinking level.", {
                        model: initialModel,
                        effort: initialThinking.currentValue,
                        cause,
                      }),
                  ),
                );
              }
            }
            return initialModel;
          }
          return current;
        }

        const advertised = antigravityModelOptions(configOptions);
        const isListed = advertised.some((option) => option.value === modelSelection.model);
        const appliedModel =
          !isListed && customModelSlugs.has(modelSelection.model)
            ? yield* runtime
                .setConfigOption("model", modelSelection.model, { allowUnlistedValue: true })
                .pipe(Effect.as(modelSelection.model))
            : yield* applyAntigravityAcpModelSelection({
                runtime,
                model: modelSelection.model,
                defaultModel: undefined,
                mapError: (cause) => cause,
              });

        const updatedConfigOptions = yield* runtime.getConfigOptions;
        const thinking = antigravityThinkingConfig(updatedConfigOptions);
        if (thinking !== undefined) {
          const currentSnapshot = yield* snapshot.getSnapshot;
          const modelEntry = currentSnapshot.models.find(
            (entry) => entry.slug === modelSelection.model,
          );
          const effort = resolveAgyEffort(modelEntry, modelSelection);
          const thinkingValues = thinking.options.flatMap((entry) =>
            "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
          );
          if (
            effort !== undefined &&
            thinkingValues.includes(effort) &&
            effort !== thinking.currentValue
          ) {
            yield* runtime.setConfigOption(thinking.id, effort).pipe(
              Effect.catchIf(
                (cause) => isAcpRequestError(cause) && cause.code === -32602,
                (cause) =>
                  Effect.logWarning("Antigravity CLI rejected thinking level.", {
                    model: modelSelection.model,
                    effort,
                    cause,
                  }),
              ),
            );
          }
        }

        return appliedModel;
      });

    const baseAdapter = yield* makeAntigravityAdapter({
      driver: ANTIGRAVITY_CLI_PROVIDER,
      runtimeHarness: "Antigravity CLI",
      instanceId,
      selfInvocation,
      makeRuntime,
      defaultModel: Effect.undefined,
      supportsNativeGoals: snapshot.getSnapshot.pipe(
        Effect.map(
          (current) => current.slashCommands?.some((command) => command.name === "goal") === true,
        ),
      ),
      ...(profileDirectory === undefined ? {} : { profileDirectory }),
      appDataDirName: "antigravity-cli",
      ownedModelOptionIds: [AGY_EFFORT_OPTION],
      applyModelSelection,
      rewriteUserText: (text, turnInput) =>
        discoverTurnSkills(turnInput.runtimePolicy.cwd ?? host.paths.cwd).pipe(
          Effect.map((skills) =>
            rewriteAgySkillMentions(
              text,
              new Set(skills.map((skill) => skill.name)),
              turnInput.inlineContextLength,
            ),
          ),
        ),
      promptFailure: (cause) =>
        isSignedOutCause(cause)
          ? makeProviderFailure({
              class: "permission_error",
              message: AGY_SIGNED_OUT_MESSAGE,
              retryable: false,
            })
          : makeProviderFailure({
              cause,
              ...(isAcpRequestError(cause)
                ? {
                    message: cause.errorMessage,
                    code: String(cause.code),
                    class: "provider_error",
                  }
                : { class: "provider_error" }),
            }),
      requiresSignIn: isSignedOutCause,
      autoModeEscalations: settings.autoModeEscalations,
      heavyQueue: yield* ContainerLayoutEnabled,
      t3Launcher: yield* T3Launcher,
      ...(profileDirectory === undefined
        ? {}
        : { permissionRulesFile: path.join(profileDirectory, "antigravity-cli", "settings.json") }),
      continuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: loggers.native,
          provider: ANTIGRAVITY_CLI_PROVIDER,
          threadId,
        }),
    });

    return yield* withAntigravityCliCommands(baseAdapter, {
      settings,
      environment: processEnvironment,
      models: snapshot.getSnapshot.pipe(Effect.map((current) => current.models)),
      discoverSkills: discoverTurnSkills,
      cliCommandNames,
      onUsageLimits,
    });
  }),
});
