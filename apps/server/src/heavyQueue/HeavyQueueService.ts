import {
  HeavyQueueError,
  type HeavyQueueRunInput,
  type HeavyQueueRunResult,
  type HeavyQueueStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { readHeavyQueueStatus, runHeavyJob } from "./heavyQueueCore.ts";

export class HeavyQueueOffError extends Schema.TaggedError<HeavyQueueOffError>()(
  "HeavyQueueOffError",
  {},
) {
  override get message(): string {
    return "Worktree workflow tools are off. Turn on Settings > Labs > Worktree workflow tools to use the heavy queue.";
  }
}

export interface HeavyQueueRunRequest extends HeavyQueueRunInput {
  readonly cwd: string;
}

export interface HeavyQueueServiceOptions {
  readonly lockPath?: string | undefined;
  readonly holderPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export class HeavyQueueService extends Context.Service<
  HeavyQueueService,
  {
    readonly status: () => Effect.Effect<HeavyQueueStatus, HeavyQueueError | HeavyQueueOffError>;
    readonly run: (
      input: HeavyQueueRunRequest,
    ) => Effect.Effect<HeavyQueueRunResult, HeavyQueueError | HeavyQueueOffError>;
  }
>()("t3/heavyQueue/HeavyQueueService") {}

const make = Effect.fn("HeavyQueueService.make")(function* (options?: HeavyQueueServiceOptions) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const requireEnabled = Effect.fn("HeavyQueueService.requireEnabled")(function* () {
    const enabled = yield* serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.worktreeWorkflowEnabled),
      Effect.orElseSucceed(() => false),
    );
    if (!enabled) {
      return yield* new HeavyQueueOffError();
    }
  });

  const status = Effect.fn("HeavyQueueService.status")(function* () {
    yield* requireEnabled();
    return yield* Effect.try({
      try: () =>
        readHeavyQueueStatus({
          stateDir: config.stateDir,
          lockPath: options?.lockPath,
          holderPath: options?.holderPath,
          env: options?.env,
          platform,
        }),
      catch: (cause) =>
        new HeavyQueueError({
          operation: "status",
          detail:
            cause instanceof Error && cause.message.length > 0
              ? cause.message
              : "Failed to read heavy queue status.",
          cause,
        }),
    });
  });

  const run = Effect.fn("HeavyQueueService.run")(function* (input: HeavyQueueRunRequest) {
    yield* requireEnabled();
    const stat = yield* fileSystem.stat(input.cwd).pipe(
      Effect.mapError(
        (cause) =>
          new HeavyQueueError({
            operation: "run",
            detail: `Working directory does not exist: ${input.cwd}`,
            cause,
          }),
      ),
    );
    if (stat.type !== "Directory") {
      return yield* new HeavyQueueError({
        operation: "run",
        detail: `Working directory is not a directory: ${input.cwd}`,
      });
    }
    return yield* Effect.tryPromise({
      try: (signal) =>
        runHeavyJob({
          stateDir: config.stateDir,
          lockPath: options?.lockPath,
          holderPath: options?.holderPath,
          env: options?.env,
          platform,
          command: input.command,
          cwd: input.cwd,
          source: "t3-mcp",
          foreground: input.foreground,
          timeoutMs: input.timeoutMs,
          stdio: "pipe",
          signal,
        }),
      catch: (cause) =>
        new HeavyQueueError({
          operation: "run",
          detail:
            cause instanceof Error && cause.message.length > 0
              ? cause.message
              : "Failed to run command in heavy queue.",
          cause,
        }),
    });
  });

  return HeavyQueueService.of({ status, run });
});

export const layerWithOptions = (options?: HeavyQueueServiceOptions) =>
  Layer.effect(HeavyQueueService, make(options));

export const layer = layerWithOptions();
