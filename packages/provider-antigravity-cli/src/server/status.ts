/**
 * Antigravity CLI status: `agy --version`, `agy models`, `agy -p /help --output-format json`,
 * and `agy usage --json`. None of these open a conversation.
 *
 * @module provider-antigravity-cli/server/status
 */
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProviderModel, ServerProviderSlashCommand } from "@t3tools/contracts/server";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import type { AntigravityCliSettings } from "../settings.ts";
import {
  AGY_DEFAULT_MODEL,
  AGY_SIGNED_OUT_MESSAGE,
  EMPTY_AGY_MODEL_CAPABILITIES,
  buildAgySlashCommands,
  isAgySignedOutOutput,
  parseAgyHelpCommands,
  parseAgyModelNameMap,
  parseAgyModels,
  parseAgyUsageResponse,
  type AgyCliCommand,
} from "./protocol.ts";

const PRESENTATION = {
  displayName: "Antigravity CLI",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  requiresNewThreadForModelChange: false,
  supportsConversationRollback: false,
} as const;

const VERSION_TIMEOUT_MS = 4_000;
const MODELS_TIMEOUT_MS = 15_000;
const HELP_TIMEOUT_MS = 10_000;
const USAGE_TIMEOUT_MS = 8_000;
const MIN_ACP_VERSION = [1, 5, 1] as const;
const UNSUPPORTED_USAGE_PATTERN =
  /unknown (?:command|subcommand|flag|option)|unrecognized (?:command|subcommand|flag|option|arguments?)|unexpected argument|flags? provided but not defined|no such command/i;

function isSupportedAgyAcpVersion(version: string | null): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  if (match === null) return true;
  const parsed = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < MIN_ACP_VERSION.length; index += 1) {
    const diff = (parsed[index] ?? 0) - MIN_ACP_VERSION[index]!;
    if (diff !== 0) return diff > 0;
  }
  return true;
}

const AGY_DEFAULT_MODEL_ENTRY: ServerProviderModel = {
  slug: AGY_DEFAULT_MODEL,
  name: "agy default",
  isCustom: false,
  capabilities: EMPTY_AGY_MODEL_CAPABILITIES,
};

const modelsFromSettings = (
  settings: AntigravityCliSettings,
  discovered: ReadonlyArray<ServerProviderModel> = [],
) =>
  providerModelsFromSettings(
    [AGY_DEFAULT_MODEL_ENTRY, ...discovered],
    settings.customModels,
    EMPTY_AGY_MODEL_CAPABILITIES,
  );

const snapshot = (
  settings: AntigravityCliSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  discovered?: ReadonlyArray<ServerProviderModel>,
  slashCommands?: ReadonlyArray<ServerProviderSlashCommand>,
): ServerProviderDraft => ({
  ...buildServerProvider({
    presentation: PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: modelsFromSettings(settings, discovered),
    ...(slashCommands === undefined ? {} : { slashCommands }),
    probe,
  }),
  supportsTextGeneration: false,
});

const runAgy = Effect.fn("AntigravityCliStatus.runAgy")(function* (
  command: string,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      extendEnv: false,
      shell: spawnCommand.shell,
    }),
  );
});

const probeAgyUsageLimits = Effect.fn("AntigravityCliStatus.probeAgyUsageLimits")(function* (
  command: string,
  probeEnvironment: NodeJS.ProcessEnv,
  checkedAt: string,
  options?: { readonly modelNameToSlug?: ReadonlyMap<string, string> },
) {
  const probeFailed = (message = "agy could not read quota usage.") =>
    makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message });
  const usageResult = yield* runAgy(command, ["usage", "--json"], probeEnvironment).pipe(
    Effect.timeoutOption(USAGE_TIMEOUT_MS),
    Effect.result,
  );
  if (Result.isFailure(usageResult) || Option.isNone(usageResult.success)) {
    return probeFailed();
  }
  const collected = usageResult.success.value;
  const combinedOutput = `${collected.stdout}\n${collected.stderr}`;
  if (collected.code !== 0) {
    if (UNSUPPORTED_USAGE_PATTERN.test(combinedOutput)) {
      return undefined;
    }
    const parsedError = parseAgyUsageResponse(collected.stdout, checkedAt)?.error;
    return probeFailed(isAgySignedOutOutput(combinedOutput) ? AGY_SIGNED_OUT_MESSAGE : parsedError);
  }
  const parsed = parseAgyUsageResponse(collected.stdout, checkedAt, options);
  if (parsed === undefined) {
    if (UNSUPPORTED_USAGE_PATTERN.test(combinedOutput)) return undefined;
    return probeFailed(isAgySignedOutOutput(combinedOutput) ? AGY_SIGNED_OUT_MESSAGE : undefined);
  }
  if (parsed.status !== undefined && parsed.status !== "SUCCESS") {
    return probeFailed(
      isAgySignedOutOutput(parsed.error ?? combinedOutput) ? AGY_SIGNED_OUT_MESSAGE : parsed.error,
    );
  }
  return parsed.limits.windows.length > 0 ? parsed.limits : probeFailed();
});

export const checkAntigravityCliUsageLimits = Effect.fn("checkAntigravityCliUsageLimits")(
  function* (
    settings: AntigravityCliSettings,
    environment: NodeJS.ProcessEnv,
  ): Effect.fn.Return<
    ServerProviderUsageLimits | undefined,
    never,
    ChildProcessSpawner.ChildProcessSpawner
  > {
    if (!settings.enabled) return undefined;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return yield* probeAgyUsageLimits(
      settings.binaryPath,
      providerProbeEnvironment(environment),
      checkedAt,
    );
  },
);
export const buildInitialAntigravityCliSnapshot = (settings: AntigravityCliSettings) =>
  Effect.map(DateTime.now, (now) =>
    snapshot(settings, DateTime.formatIso(now), {
      installed: settings.enabled,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking the Antigravity CLI..."
        : "Antigravity CLI is disabled in T3 Code settings.",
    }),
  );

export const checkAntigravityCliStatus = Effect.fn("checkAntigravityCliStatus")(function* (
  settings: AntigravityCliSettings,
  environment: NodeJS.ProcessEnv,
  options?: {
    readonly onHelpCommands?: (commands: ReadonlyArray<AgyCliCommand>) => Effect.Effect<void>;
  },
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Antigravity CLI is disabled in T3 Code settings.",
    });
  }
  const command = settings.binaryPath;
  const probeEnvironment = providerProbeEnvironment(environment);

  const versionResult = yield* runAgy(command, ["--version"], probeEnvironment).pipe(
    Effect.timeoutOption(VERSION_TIMEOUT_MS),
    Effect.result,
  );
  if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
    const missing = Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "agy is not installed or not on PATH. Install the Antigravity CLI, or set its binary path."
        : "agy is installed but did not report its version.",
    });
  }
  const version = parseCliVersionResult(versionResult.success.value);
  if (version !== null && !isSupportedAgyAcpVersion(version)) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: `Antigravity CLI ${version} does not support ACP for T3 Code. Update agy to ${MIN_ACP_VERSION.join(".")} or newer, then refresh.`,
    });
  }

  const modelsResult = yield* runAgy(command, ["models"], probeEnvironment).pipe(
    Effect.timeoutOption(MODELS_TIMEOUT_MS),
    Effect.result,
  );
  const listed =
    Result.isSuccess(modelsResult) && Option.isSome(modelsResult.success)
      ? modelsResult.success.value
      : undefined;
  if (listed !== undefined && isAgySignedOutOutput(`${listed.stdout}\n${listed.stderr}`)) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unauthenticated" },
      message: AGY_SIGNED_OUT_MESSAGE,
    });
  }
  const models = listed?.code === 0 ? parseAgyModels(listed.stdout) : [];
  if (models.length > 0) {
    const modelNameToSlug = parseAgyModelNameMap(listed!.stdout);
    const [helpCommands, usageLimits] = yield* Effect.all(
      [
        runAgy(command, ["-p", "/help", "--output-format", "json"], probeEnvironment).pipe(
          Effect.timeoutOption(HELP_TIMEOUT_MS),
          Effect.result,
          Effect.map((result) =>
            Result.isSuccess(result) &&
            Option.isSome(result.success) &&
            result.success.value.code === 0
              ? parseAgyHelpCommands(result.success.value.stdout)
              : undefined,
          ),
        ),
        probeAgyUsageLimits(command, probeEnvironment, checkedAt, { modelNameToSlug }),
      ],
      { concurrency: "unbounded" },
    );
    if (helpCommands !== undefined && options?.onHelpCommands !== undefined) {
      yield* options.onHelpCommands(helpCommands);
    }
    return snapshot(
      settings,
      checkedAt,
      {
        installed: true,
        version,
        status: "ready",
        auth: { status: "authenticated" },
        ...(usageLimits === undefined ? {} : { usageLimits }),
      },
      models,
      buildAgySlashCommands(helpCommands),
    );
  }
  return snapshot(settings, checkedAt, {
    installed: true,
    version,
    status: "warning",
    auth: { status: "unknown" },
    message: "agy is installed, but T3 Code could not list its models.",
  });
});
