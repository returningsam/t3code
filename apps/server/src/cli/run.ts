import { HeavyQueueStatus } from "@t3tools/contracts/heavyQueue";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { readHeavyQueueStatus, runHeavyJob } from "../heavyQueue/heavyQueueCore.ts";
import { baseDirFlag } from "./config.ts";
import {
  requireWorktreeWorkflowEnabledOffline,
  WorktreeWorkflowOffError,
} from "./worktreeWorkflowGate.ts";

export class RunCliUsageError extends Schema.TaggedError<RunCliUsageError>()("RunCliUsageError", {
  detail: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = 2;
  override get message(): string {
    return this.detail;
  }
}

export class RunCliError extends Schema.TaggedError<RunCliError>()("RunCliError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

const RunKnownError = Schema.Union([WorktreeWorkflowOffError, RunCliUsageError, RunCliError]);
const isRunKnownError = Schema.is(RunKnownError);

const encodeStatusJson = Schema.encodeEffect(fromJsonStringPretty(HeavyQueueStatus));

const reportRunErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      isRunKnownError(error) ? Console.error(error.message) : Effect.void,
    ),
  );

function formatHeavyQueueStatusText(status: HeavyQueueStatus): string {
  const lines: Array<string> = [];
  if (!status.available) {
    lines.push(`Heavy queue locking is unavailable on this platform (${status.lockPath}).`);
    return lines.join("\n");
  }

  lines.push(`Heavy queue: ${status.locked ? "running" : "idle"} (${status.lockPath})`);
  if (status.locked) {
    if (status.holder !== null) {
      lines.push(`  Holder: ${status.holder.who}`);
      const details = [
        status.holder.source,
        ...(status.holder.pid !== null ? [`pid ${status.holder.pid}`] : []),
        ...(status.holder.startedAt !== null ? [`since ${status.holder.startedAt}`] : []),
      ];
      lines.push(`  Details: ${details.join(", ")}`);
    } else {
      lines.push("  Holder: unknown process");
    }
  }

  if (status.waiters.length === 0) {
    lines.push("Waiting: none");
  } else {
    lines.push(`Waiting (${status.waiters.length}):`);
    for (const waiter of status.waiters) {
      lines.push(
        `  - ${waiter.who} (${waiter.source}, pid ${waiter.pid}, queued ${waiter.queuedAt})`,
      );
    }
  }
  return lines.join("\n");
}

export interface RunHeavyCliOptions {
  readonly queue: string;
  readonly fg: boolean;
  readonly status: boolean;
  readonly json: boolean;
  readonly baseDir?: string | undefined;
  readonly command: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly lockPath?: string | undefined;
  readonly holderPath?: string | undefined;
  readonly stdio?: "inherit" | "pipe" | undefined;
}

export const executeRunCommand = Effect.fn("cli.run.execute")(function* (
  options: RunHeavyCliOptions,
) {
  if (options.queue !== "heavy") {
    return yield* new RunCliUsageError({
      detail: `Unsupported queue "${options.queue}". Pass --queue heavy.`,
    });
  }

  if (options.status) {
    if (options.command.length > 0) {
      return yield* new RunCliUsageError({
        detail: "Cannot pass a command together with --status.",
      });
    }
    const { paths } = yield* requireWorktreeWorkflowEnabledOffline(
      Option.fromNullishOr(options.baseDir),
    );
    const platform = yield* HostProcess.Platform;
    const status = yield* Effect.try({
      try: () =>
        readHeavyQueueStatus({
          stateDir: paths.stateDir,
          lockPath: options.lockPath,
          holderPath: options.holderPath,
          env: options.env,
          platform,
        }),
      catch: (cause) =>
        new RunCliError({
          detail:
            cause instanceof Error && cause.message.length > 0
              ? cause.message
              : "Failed to read heavy queue status.",
          cause,
        }),
    });
    const output = options.json
      ? yield* encodeStatusJson(status).pipe(
          Effect.mapError(
            (cause) =>
              new RunCliError({
                detail: "Failed to encode heavy queue status as JSON.",
                cause,
              }),
          ),
        )
      : formatHeavyQueueStatusText(status);
    yield* Console.log(output);
    return { exitCode: 0, status } as const;
  }

  if (options.json) {
    return yield* new RunCliUsageError({
      detail: "--json is only supported with --status.",
    });
  }

  if (options.command.length === 0) {
    return yield* new RunCliUsageError({
      detail:
        "Usage: t3 run --queue heavy [--fg] [--base-dir <dir>] -- <command...>\n       t3 run --queue heavy --status [--json] [--base-dir <dir>]",
    });
  }

  const { paths } = yield* requireWorktreeWorkflowEnabledOffline(
    Option.fromNullishOr(options.baseDir),
  );
  const platform = yield* HostProcess.Platform;
  const result = yield* Effect.callback<Awaited<ReturnType<typeof runHeavyJob>>, RunCliError>(
    (resume) => {
      const controller = new AbortController();
      const jobPromise = runHeavyJob({
        stateDir: paths.stateDir,
        lockPath: options.lockPath,
        holderPath: options.holderPath,
        env: options.env,
        platform,
        command: options.command,
        cwd: options.cwd ?? process.cwd(),
        source: "t3-cli",
        foreground: options.fg,
        stdio: options.stdio ?? "inherit",
        signal: controller.signal,
        onWaiting: ({ lockPath, holder }) => {
          const holderText = holder !== null ? holder.who : "another heavy job";
          process.stderr.write(`t3 run: waiting for ${lockPath}, held by ${holderText}\n`);
        },
      });
      void jobPromise.then(
        (value) => resume(Effect.succeed(value)),
        (cause) =>
          resume(
            Effect.fail(
              new RunCliError({
                detail:
                  cause instanceof Error && cause.message.length > 0
                    ? cause.message
                    : "Failed to run command in heavy queue.",
                cause,
              }),
            ),
          ),
      );
      // Wait for child shutdown and temp/holder cleanup before NodeRuntime.runMain exits.
      return Effect.sync(() => {
        controller.abort();
      }).pipe(
        Effect.andThen(
          Effect.promise(() => jobPromise.catch(() => undefined)).pipe(
            Effect.timeoutOption("5 seconds"),
          ),
        ),
        Effect.asVoid,
      );
    },
  );

  return { exitCode: result.exitCode, result } as const;
});

const queueFlag = Flag.String("queue").pipe(
  Flag.withDescription("Job queue to use (currently only 'heavy')."),
);

const fgFlag = Flag.Boolean("fg").pipe(
  Flag.withDescription("Keep normal CPU priority instead of running under nice -n 10."),
  Flag.withDefault(false),
);

const statusFlag = Flag.Boolean("status").pipe(
  Flag.withDescription(
    "Print the current heavy-queue holder and waiting jobs without running a command.",
  ),
  Flag.withDefault(false),
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Format --status output as JSON."),
  Flag.withDefault(false),
);

const commandArg = Argument.variadic(
  Argument.String("command").pipe(
    Argument.withDescription("Command and arguments to run (place -- before command flags)."),
  ),
);

export const runCommand = Command.make("run", {
  queue: queueFlag,
  fg: fgFlag,
  status: statusFlag,
  json: jsonFlag,
  baseDir: baseDirFlag,
  command: commandArg,
}).pipe(
  Command.withDescription(
    "Run a heavy command (tests, typechecks, builds, installs) through the shared heavy-job queue, or inspect queue status.",
  ),
  Command.withHandler(({ queue, fg, status, json, baseDir, command }) =>
    executeRunCommand({
      queue,
      fg,
      status,
      json,
      baseDir: Option.getOrUndefined(baseDir),
      command,
    }).pipe(
      Effect.tap(({ exitCode }) =>
        Effect.sync(() => {
          if (exitCode !== 0) {
            process.exitCode = exitCode;
          }
        }),
      ),
      Effect.asVoid,
      reportRunErrors,
    ),
  ),
);
