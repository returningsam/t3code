// Wraps an ACP-backed Antigravity CLI adapter so one-shot CLI utility commands
// (`/usage`, `/credits`, `/help`, etc.) run via `agy --print` without disturbing
// the live ACP session, and `$skill` mentions are rewritten on steered turns too.
import type { ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel, ServerProviderSkill } from "@t3tools/contracts/server";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import type { AntigravityCliSettings } from "../settings.ts";
import {
  AGY_DEFAULT_MODEL,
  AGY_SIGNED_OUT_MESSAGE,
  DEFAULT_AGY_CLI_COMMAND_NAMES,
  agyPrintCommandArgs,
  formatAgyUsageMarkdown,
  isAgySignedOutOutput,
  matchAgyCliCommand,
  parseAgyUsageResponse,
  resolveAgyEffort,
} from "./protocol.ts";
import { rewriteAgySkillMentions } from "./skills.ts";

export const ANTIGRAVITY_CLI_PROVIDER = ProviderDriverKind.make("antigravityCli");
const DRIVER = ANTIGRAVITY_CLI_PROVIDER;

const STOP_TIMEOUT = "5 seconds";
const CLI_COMMAND_TIMEOUT = "60 seconds";
const CLI_COMMAND_MAX_STDOUT_BYTES = 1_048_576;
const CLI_COMMAND_MAX_STDERR_BYTES = 65_536;
const CLI_OUTPUT_TRUNCATED_MARKER = "\n\n[Output truncated]";

export interface AntigravityCliCommandsOptions {
  readonly settings: AntigravityCliSettings;
  readonly environment: NodeJS.ProcessEnv;
  /** The provider's current models, which carry each model's default effort. */
  readonly models: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  /** Re-read filesystem skills on send, merged with cached CLI-discovered built-in skills. */
  readonly discoverSkills: (cwd: string) => Effect.Effect<ReadonlyArray<ServerProviderSkill>>;
  /** Lowercase CLI-answered command names and aliases run via one-shot `agy --print`. */
  readonly cliCommandNames?: Effect.Effect<ReadonlySet<string>>;
  /** Publishes refreshed account quota limits when `/usage` or `/quota` runs. */
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
}

interface ActiveCliTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly kill: Effect.Effect<void>;
  readonly cleanup: Effect.Effect<void>;
  providerTurn: OrchestrationV2ProviderTurn;
  nextOrdinal: number;
  interruptRequested: boolean;
  readonly done: Deferred.Deferred<void>;
}

const emptyCliCommandOutput = (commandName: string): string => {
  switch (commandName) {
    case "agents":
      return "No custom agents configured.";
    case "hooks":
      return "No hooks configured.";
    default:
      return "No output returned.";
  }
};

const nativeRef = (nativeId: string) => ({
  driver: DRIVER,
  nativeId,
  strength: "weak" as const,
});

const agyFailureText = (error: string | undefined) =>
  error === undefined || error.trim().length === 0
    ? "agy reported an error."
    : isAgySignedOutOutput(error)
      ? AGY_SIGNED_OUT_MESSAGE
      : error.trim();

export const withAntigravityCliCommands = Effect.fn("withAntigravityCliCommands")(function* (
  baseAdapter: ProviderAdapter.ProviderAdapter["Service"],
  options: AntigravityCliCommandsOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const host = yield* ProviderHost.ProviderHost;
  const agentScope = yield* AgentScope;

  const protocolError = (detail: string) =>
    new ProviderAdapter.ProviderAdapterProtocolError({ driver: DRIVER, detail });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: baseAdapter.instanceId,
    driver: baseAdapter.driver,
    ...(baseAdapter.checksVersionAtHandshake === undefined
      ? {}
      : { checksVersionAtHandshake: baseAdapter.checksVersionAtHandshake }),
    getCapabilities: baseAdapter.getCapabilities,
    planSelectionTransition: baseAdapter.planSelectionTransition,
    openSession: Effect.fn("AntigravityCliCommands.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      if (!options.settings.enabled) {
        return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: DRIVER,
          providerSessionId: input.providerSessionId,
          cause: protocolError("Antigravity CLI is disabled"),
        });
      }
      const sessionScope = yield* Effect.scope;
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterEvent,
        ProviderAdapter.ProviderAdapterError | Cause.Done
      >();
      const forwarderDone = yield* Deferred.make<void>();
      let forwardedCount = 0;
      // Registered before baseAdapter.openSession so LIFO close lets the base adapter
      // emit its shutdown events before the forwarder stops and `events` ends.
      const forwarderScope = yield* Scope.fork(sessionScope);
      const drainForwarder = Effect.gen(function* () {
        for (let attempt = 0; attempt < 32; attempt += 1) {
          if (yield* Deferred.isDone(forwarderDone)) return;
          const before = forwardedCount;
          yield* Effect.yieldNow;
          if (forwardedCount === before && attempt >= 2) return;
        }
      });
      yield* Effect.addFinalizer(() =>
        drainForwarder.pipe(
          Effect.andThen(Scope.close(forwarderScope, Exit.void)),
          Effect.andThen(Queue.end(events)),
        ),
      );

      const baseSession = yield* baseAdapter.openSession(input);
      const cliScope = yield* Scope.fork(sessionScope);
      const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
      const permit = yield* Semaphore.make(1);

      let session: OrchestrationV2ProviderSession = baseSession.providerSession;
      let thread: OrchestrationV2ProviderThread | undefined;
      let activeCliTurn: ActiveCliTurn | undefined;
      let activeBaseTurnId: ProviderTurnId | undefined;
      let pendingBaseAttemptId: string | undefined;
      let pendingBaseRunOrdinal: number | undefined;
      let closed = false;

      const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      const updateSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
      ) {
        session = { ...session, status, lastError, updatedAt: yield* DateTime.now };
        yield* emit({ type: "provider_session.updated", driver: DRIVER, providerSession: session });
      });

      const updateThread = Effect.fnUntraced(function* (
        patch: Partial<OrchestrationV2ProviderThread>,
      ) {
        if (thread === undefined) return;
        thread = { ...thread, ...patch, updatedAt: yield* DateTime.now };
        yield* emit({ type: "provider_thread.updated", driver: DRIVER, providerThread: thread });
      });

      const publishCliMessage = Effect.fnUntraced(function* (turn: ActiveCliTurn, text: string) {
        if (text.trim().length === 0) return;
        const now = yield* DateTime.now;
        const nativeItemId = `${turn.providerTurn.id}:cli`;
        const nodeId = IdAllocator.derive.nodeFromProviderItem({ driver: DRIVER, nativeItemId });
        const itemId = IdAllocator.derive.turnItemFromProviderItem({
          driver: DRIVER,
          nativeItemId,
        });
        const messageId = IdAllocator.derive.messageFromProviderItem({
          driver: DRIVER,
          nativeItemId,
        });
        const itemRef = nativeRef(nativeItemId);
        const ordinal = turn.nextOrdinal++;
        yield* emit({
          type: "node.updated",
          driver: DRIVER,
          node: {
            id: nodeId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind: "assistant_message",
            status: "completed",
            countsForRun: false,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: itemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: now,
          },
        });
        yield* emit({
          type: "message.updated",
          driver: DRIVER,
          message: {
            id: messageId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId,
            role: "assistant",
            text,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: now,
            updatedAt: now,
          },
        });
        const turnItem: OrchestrationV2TurnItem = {
          id: itemId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: itemRef,
          parentItemId: null,
          ordinal,
          startedAt: now,
          updatedAt: now,
          status: "completed",
          title: null,
          completedAt: now,
          type: "assistant_message",
          messageId,
          text,
          streaming: false,
        };
        yield* emit({ type: "turn_item.updated", driver: DRIVER, turnItem });
      });

      const finishCliTurn = Effect.fnUntraced(function* (
        turn: ActiveCliTurn,
        status: "completed" | "interrupted" | "failed" | "cancelled",
        detail?: string,
      ) {
        if (activeCliTurn !== turn) return;
        activeCliTurn = undefined;
        const completedAt = yield* DateTime.now;
        turn.providerTurn = {
          ...turn.providerTurn,
          status,
          completedAt,
          promptDropped: true as const,
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: DRIVER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* updateThread({ status: "idle" });
        yield* updateSession("ready", status === "failed" ? (detail ?? null) : null);
        if (status === "failed") {
          const message = detail ?? "agy turn failed.";
          const isSignedOut = message === AGY_SIGNED_OUT_MESSAGE || isAgySignedOutOutput(message);
          const failure = isSignedOut
            ? makeProviderFailure({
                class: "permission_error",
                message: AGY_SIGNED_OUT_MESSAGE,
                retryable: false,
              })
            : makeProviderFailure({
                class: "provider_error",
                message,
              });
          const failureItem = makeProviderFailureTurnItem({
            driver: DRIVER,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.input.rootNodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            itemOrdinal: turn.nextOrdinal++,
            failure,
            occurredAt: completedAt,
          });
          yield* emit({ type: "turn_item.updated", driver: DRIVER, turnItem: failureItem });
          yield* emit({
            type: "turn.terminal",
            driver: DRIVER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status: "failed",
            failure,
            failureItemOrdinal: failureItem.ordinal,
            threadDisposition: "reusable",
            promptDropped: true as const,
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: DRIVER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
            promptDropped: true as const,
          });
        }
        yield* Deferred.succeed(turn.done, undefined);
      });

      yield* baseSession.events.pipe(
        Stream.runForEach((event) =>
          permit.withPermits(1)(
            Effect.gen(function* () {
              if (event.type === "provider_session.updated") {
                if (activeCliTurn !== undefined) {
                  session = {
                    ...event.providerSession,
                    status: "running",
                    model: session.model,
                  };
                  return;
                }
                session = event.providerSession;
              } else if (event.type === "provider_thread.updated") {
                thread = event.providerThread;
              } else if (event.type === "provider_turn.updated") {
                if (event.providerTurn.runAttemptId === pendingBaseAttemptId) {
                  pendingBaseAttemptId = undefined;
                  pendingBaseRunOrdinal = undefined;
                }
                if (event.providerTurn.status === "running") {
                  activeBaseTurnId = event.providerTurn.id;
                } else if (activeBaseTurnId === event.providerTurn.id) {
                  activeBaseTurnId = undefined;
                }
              } else if (event.type === "turn.terminal") {
                if (activeBaseTurnId === event.providerTurnId) {
                  activeBaseTurnId = undefined;
                }
                if (
                  pendingBaseRunOrdinal !== undefined &&
                  event.runOrdinal === pendingBaseRunOrdinal
                ) {
                  pendingBaseAttemptId = undefined;
                  pendingBaseRunOrdinal = undefined;
                }
              }
              yield* Queue.offer(events, event);
              forwardedCount += 1;
            }),
          ),
        ),
        Effect.matchCauseEffect({
          onFailure: (cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.void : Queue.failCause(events, cause),
          onSuccess: () => Queue.end(events),
        }),
        Effect.ensuring(Deferred.succeed(forwarderDone, undefined).pipe(Effect.asVoid)),
        Effect.forkIn(forwarderScope),
      );

      // Runs first on session close: cancels any active CLI command before baseSession closes.
      yield* Effect.addFinalizer(() =>
        permit.withPermits(1)(
          Effect.gen(function* () {
            closed = true;
            if (activeCliTurn !== undefined) {
              const turn = activeCliTurn;
              turn.interruptRequested = true;
              yield* turn.kill;
              yield* turn.cleanup;
              yield* finishCliTurn(turn, "cancelled");
            }
          }),
        ),
      );

      const startCliCommandTurn = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        cliCommand: { readonly name: string; readonly commandText: string },
      ) {
        const models = yield* options.models;
        const model =
          turnInput.modelSelection.model === AGY_DEFAULT_MODEL
            ? undefined
            : turnInput.modelSelection.model;
        const effort =
          model === undefined
            ? undefined
            : resolveAgyEffort(
                models.find((entry) => entry.slug === model),
                turnInput.modelSelection,
              );
        const isUsageCommand = cliCommand.name === "usage" || cliCommand.name === "quota";
        const outputFormat = isUsageCommand ? "json" : "text";
        const args = agyPrintCommandArgs(cliCommand.commandText, {
          outputFormat,
          model,
          effort,
        });
        const turnCwd = turnInput.runtimePolicy.cwd ?? cwd;
        const commandScope = yield* Scope.fork(cliScope);
        const child = yield* Effect.gen(function* () {
          const command = options.settings.binaryPath;
          const wrapped = yield* agentScope.wrap({
            command,
            args,
            name: "agy",
            threadId: input.threadId,
            env: options.environment,
          });
          const spawnCommand = yield* resolveSpawnCommand(wrapped.command, wrapped.args, {
            env: options.environment,
          });
          return yield* spawner
            .spawn(
              ChildProcess.make(spawnCommand.command, spawnCommand.args, {
                cwd: turnCwd,
                env: options.environment,
                extendEnv: false,
                shell: spawnCommand.shell,
                forceKillAfter: "2 seconds",
              }),
            )
            .pipe(
              Scope.provide(commandScope),
              Effect.mapError(() =>
                protocolError(`Could not start ${command}. Check the agy binary path in settings.`),
              ),
            );
        }).pipe(Effect.onError(() => Scope.close(commandScope, Exit.void)));

        const startedAt = yield* DateTime.now;
        const nativeTurnId = `${turnInput.providerThread.id}:attempt:${turnInput.attemptId}`;
        const turn: ActiveCliTurn = {
          input: turnInput,
          kill: child.kill({ forceKillAfter: "2 seconds" }).pipe(Effect.ignore),
          cleanup: Scope.close(commandScope, Exit.void),
          providerTurn: {
            id: IdAllocator.derive.providerTurn({ driver: DRIVER, nativeTurnId }),
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: nativeRef(nativeTurnId),
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt,
            completedAt: null,
          },
          nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
          interruptRequested: false,
          done: yield* Deferred.make<void>(),
        };
        thread = turnInput.providerThread;
        activeCliTurn = turn;
        session = { ...session, model: turnInput.modelSelection.model };
        yield* emit({
          type: "provider_turn.updated",
          driver: DRIVER,
          threadId: turnInput.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* updateThread({
          status: "active",
          firstRunOrdinal: thread.firstRunOrdinal ?? turnInput.runOrdinal,
          lastRunOrdinal: turnInput.runOrdinal,
        });
        yield* updateSession("running");

        yield* Effect.all(
          [
            collectUint8StreamText({
              stream: child.stdout,
              maxBytes: CLI_COMMAND_MAX_STDOUT_BYTES,
              truncatedMarker: isUsageCommand ? undefined : CLI_OUTPUT_TRUNCATED_MARKER,
            }),
            collectUint8StreamText({
              stream: child.stderr,
              maxBytes: CLI_COMMAND_MAX_STDERR_BYTES,
              truncatedMarker: CLI_OUTPUT_TRUNCATED_MARKER,
            }),
            child.exitCode.pipe(Effect.map(Number)),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.timeoutOption(CLI_COMMAND_TIMEOUT),
          Effect.flatMap((completed) =>
            permit.withPermits(1)(
              Effect.gen(function* () {
                if (Option.isNone(completed)) {
                  yield* turn.kill;
                  yield* Scope.close(commandScope, Exit.void);
                  if (closed || activeCliTurn !== turn) return;
                  return yield* finishCliTurn(
                    turn,
                    turn.interruptRequested ? "interrupted" : "failed",
                    turn.interruptRequested
                      ? undefined
                      : `agy ${cliCommand.commandText} timed out.`,
                  );
                }
                yield* Scope.close(commandScope, Exit.void);
                if (closed || activeCliTurn !== turn) return;
                if (turn.interruptRequested) return yield* finishCliTurn(turn, "interrupted");
                const [stdoutResult, stderrResult, exitCode] = completed.value;
                const stdout = stdoutResult.text;
                const stderr = stderrResult.text;
                if (exitCode !== 0) {
                  const parsedUsageError = isUsageCommand
                    ? parseAgyUsageResponse(stdout, DateTime.formatIso(yield* DateTime.now))?.error
                    : undefined;
                  const detail = parsedUsageError || stderr.trim() || stdout.trim();
                  return yield* finishCliTurn(
                    turn,
                    "failed",
                    detail.length > 0
                      ? agyFailureText(detail)
                      : `agy ${cliCommand.commandText} exited with code ${exitCode}.`,
                  );
                }
                let outputText: string;
                if (isUsageCommand) {
                  const checkedAt = DateTime.formatIso(yield* DateTime.now);
                  const parsed = parseAgyUsageResponse(stdout, checkedAt);
                  if (parsed !== undefined) {
                    if (parsed.status !== undefined && parsed.status !== "SUCCESS") {
                      return yield* finishCliTurn(turn, "failed", agyFailureText(parsed.error));
                    }
                    if (options.onUsageLimits !== undefined && parsed.limits.windows.length > 0) {
                      yield* options
                        .onUsageLimits({
                          checkedAt: parsed.limits.checkedAt,
                          windows: parsed.limits.windows,
                          complete: true,
                        })
                        .pipe(Effect.ignore);
                    }
                    outputText = formatAgyUsageMarkdown(parsed.groups);
                  } else if (stdoutResult.truncated) {
                    return yield* finishCliTurn(
                      turn,
                      "failed",
                      `agy ${cliCommand.commandText} output exceeded the size limit.`,
                    );
                  } else {
                    outputText = stdout.trim() || "No quota usage reported.";
                  }
                } else {
                  outputText = stdout.trim() || emptyCliCommandOutput(cliCommand.name);
                }
                yield* publishCliMessage(turn, outputText);
                yield* finishCliTurn(turn, "completed");
              }),
            ),
          ),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () =>
              permit.withPermits(1)(
                Effect.gen(function* () {
                  yield* Scope.close(commandScope, Exit.void);
                  if (closed || activeCliTurn !== turn) return;
                  yield* finishCliTurn(
                    turn,
                    turn.interruptRequested ? "interrupted" : "failed",
                    turn.interruptRequested ? undefined : `agy ${cliCommand.commandText} failed.`,
                  );
                }),
              ),
          ),
          Effect.forkIn(cliScope),
        );
      });

      const wrapTurnStartError = (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        cause: unknown,
      ) =>
        new ProviderAdapter.ProviderAdapterTurnStartError({
          driver: DRIVER,
          threadId: turnInput.threadId,
          providerThreadId: turnInput.providerThread.id,
          runId: turnInput.runId,
          cause,
          refusedBeforePrompt: true,
        });

      const clearPendingBaseTurn = (attemptId: string) =>
        permit.withPermits(1)(
          Effect.sync(() => {
            if (pendingBaseAttemptId === attemptId) {
              pendingBaseAttemptId = undefined;
              pendingBaseRunOrdinal = undefined;
            }
          }),
        );

      const startTurn: ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"] = Effect.fn(
        "AntigravityCliCommands.startTurn",
      )(function* (turnInput) {
        const target = yield* permit.withPermits(1)(
          Effect.gen(function* () {
            if (closed) {
              return yield* wrapTurnStartError(
                turnInput,
                protocolError("The Antigravity CLI session is closed"),
              );
            }
            if (
              activeCliTurn !== undefined ||
              activeBaseTurnId !== undefined ||
              pendingBaseAttemptId !== undefined
            ) {
              return yield* wrapTurnStartError(
                turnInput,
                protocolError("agy already has an active turn"),
              );
            }
            const cliCommandNames = yield* (
              options.cliCommandNames ?? Effect.succeed(DEFAULT_AGY_CLI_COMMAND_NAMES)
            );
            const cliCommand =
              turnInput.message.attachments.length === 0
                ? matchAgyCliCommand(
                    turnInput.message.text,
                    cliCommandNames,
                    turnInput.inlineContextLength,
                  )
                : undefined;
            if (cliCommand !== undefined) {
              yield* startCliCommandTurn(turnInput, cliCommand).pipe(
                Effect.mapError((cause) => wrapTurnStartError(turnInput, cause)),
              );
              return "cli" as const;
            }
            pendingBaseAttemptId = turnInput.attemptId;
            pendingBaseRunOrdinal = turnInput.runOrdinal;
            return "base" as const;
          }),
        );
        if (target === "base") {
          yield* baseSession
            .startTurn(turnInput)
            .pipe(Effect.onError(() => clearPendingBaseTurn(turnInput.attemptId)));
        }
      });

      const {
        subscribeEvents: _subscribeEvents,
        providerSession: _providerSession,
        ...restBaseSession
      } = baseSession;
      const baseCompactThread = baseSession.compactThread;

      return {
        ...restBaseSession,
        get providerSession() {
          return session;
        },
        events: Stream.fromQueue(events),
        ensureThread: Effect.fn("AntigravityCliCommands.ensureThread")(function* (args) {
          yield* permit.withPermits(1)(
            Effect.gen(function* () {
              if (closed) {
                return yield* new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: DRIVER,
                  threadId: args.threadId,
                  cause: protocolError("The Antigravity CLI session is closed"),
                });
              }
              if (activeCliTurn !== undefined) {
                return yield* new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: DRIVER,
                  threadId: args.threadId,
                  cause: protocolError("Cannot change threads during an agy turn"),
                });
              }
            }),
          );
          const ensured = yield* baseSession.ensureThread(args);
          yield* permit.withPermits(1)(
            Effect.sync(() => {
              thread = ensured;
            }),
          );
          return ensured;
        }),
        resumeThread: Effect.fn("AntigravityCliCommands.resumeThread")(function* (args) {
          yield* permit.withPermits(1)(
            Effect.gen(function* () {
              if (closed) {
                return yield* new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: DRIVER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: args.providerThread.id,
                  cause: protocolError("The Antigravity CLI session is closed"),
                });
              }
              if (activeCliTurn !== undefined) {
                return yield* new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: DRIVER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: args.providerThread.id,
                  cause: protocolError("Cannot resume a thread during an agy turn"),
                });
              }
            }),
          );
          const resumed = yield* baseSession.resumeThread(args);
          yield* permit.withPermits(1)(
            Effect.sync(() => {
              thread = resumed;
            }),
          );
          return resumed;
        }),
        startTurn,
        ...(baseCompactThread === undefined
          ? {}
          : {
              compactThread: Effect.fn("AntigravityCliCommands.compactThread")(
                function* (turnInput) {
                  yield* permit.withPermits(1)(
                    Effect.gen(function* () {
                      if (closed) {
                        return yield* wrapTurnStartError(
                          turnInput,
                          protocolError("The Antigravity CLI session is closed"),
                        );
                      }
                      if (
                        activeCliTurn !== undefined ||
                        activeBaseTurnId !== undefined ||
                        pendingBaseAttemptId !== undefined
                      ) {
                        return yield* wrapTurnStartError(
                          turnInput,
                          protocolError("agy already has an active turn"),
                        );
                      }
                      pendingBaseAttemptId = turnInput.attemptId;
                      pendingBaseRunOrdinal = turnInput.runOrdinal;
                    }),
                  );
                  yield* baseCompactThread(turnInput).pipe(
                    Effect.onError(() => clearPendingBaseTurn(turnInput.attemptId)),
                  );
                },
              ),
            }),
        steerTurn: Effect.fn("AntigravityCliCommands.steerTurn")(function* (args) {
          if (
            activeCliTurn !== undefined &&
            activeCliTurn.providerTurn.id === args.providerTurnId
          ) {
            return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver: DRIVER,
              providerThreadId: args.providerThread.id,
            });
          }
          const skills = yield* options.discoverSkills(cwd);
          const rewrittenText = rewriteAgySkillMentions(
            args.message.text,
            new Set(skills.map((skill) => skill.name)),
          );
          yield* baseSession.steerTurn({
            ...args,
            message: { ...args.message, text: rewrittenText },
          });
        }),
        interruptTurn: Effect.fn("AntigravityCliCommands.interruptTurn")(function* (args) {
          const turn = activeCliTurn;
          if (turn !== undefined && turn.providerTurn.id === args.providerTurnId) {
            turn.interruptRequested = true;
            yield* turn.kill;
            const stopped = yield* Deferred.await(turn.done).pipe(
              Effect.timeoutOption(STOP_TIMEOUT),
            );
            if (Option.isNone(stopped)) {
              yield* permit.withPermits(1)(
                turn.cleanup.pipe(Effect.andThen(finishCliTurn(turn, "interrupted"))),
              );
            }
            return;
          }
          yield* baseSession.interruptTurn(args);
        }),
      } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
    }),
  });
});
