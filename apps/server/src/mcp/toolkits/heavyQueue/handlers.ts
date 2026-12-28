import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { T3Launcher } from "../../../cli/T3Launcher.ts";
import * as HeavyQueueService from "../../../heavyQueue/HeavyQueueService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { HeavyQueueToolkit } from "./tools.ts";

/** Auto threads stay refused: the tool runs commands outside their provider's own review. */
const heavyRunRefusal = T3Launcher.pipe(
  Effect.flatten,
  Effect.map(
    ({ command }) =>
      `t3_heavy_run needs a full-access thread in default mode, so this caller can't use it. If you may run shell commands, run the same command as \`${command} run --queue heavy -- <command>\`. Don't run it outside the queue.`,
  ),
);

export const layer = McpToolAccess.toLayer(HeavyQueueToolkit, {
  t3_heavy_run: McpToolAccess.writesEnvironment(
    (input, check) =>
      Effect.gen(function* () {
        const caller = yield* check;
        if (caller.scope.client?.linked === true) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Linked environments cannot run commands in this environment's heavy queue.",
          });
        }

        let cwd = input.cwd;
        if (cwd === undefined) {
          if (caller.caller === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "target_required",
              message: "Pass cwd: this MCP client is not running inside a T3 thread.",
            });
          }
          if (caller.caller.worktreePath !== null) {
            cwd = caller.caller.worktreePath;
          } else {
            const projects = yield* ProjectService.ProjectService;
            const project = yield* projects
              .getById(caller.caller.projectId)
              .pipe(Effect.mapError(unavailable));
            if (Option.isNone(project)) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "The calling thread's project was not found. Pass cwd explicitly.",
              });
            }
            cwd = project.value.workspaceRoot;
          }
        }

        const heavyQueue = yield* HeavyQueueService.HeavyQueueService;
        return yield* heavyQueue.run({ ...input, cwd }).pipe(
          Effect.catchTags({
            HeavyQueueOffError: (error) =>
              Effect.fail(
                new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
              ),
            HeavyQueueError: (error) =>
              Effect.fail(
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
              ),
          }),
        );
      }),
    { fullAccessRefusal: heavyRunRefusal },
  ),
  t3_heavy_status: McpToolAccess.reads(() =>
    HeavyQueueService.HeavyQueueService.pipe(
      Effect.flatMap((heavyQueue) => heavyQueue.status()),
      Effect.catchTags({
        HeavyQueueOffError: (error) =>
          Effect.fail(
            new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
          ),
        HeavyQueueError: (error) =>
          Effect.fail(
            new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
      }),
    ),
  ),
});
