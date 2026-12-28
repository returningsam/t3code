import {
  HeavyQueueRunInput,
  HeavyQueueRunResult,
  HeavyQueueStatus,
} from "@t3tools/contracts/heavyQueue";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as HeavyQueueService from "../../../heavyQueue/HeavyQueueService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const HeavyQueueToolkit = Toolkit.make(
  Tool.make("t3_heavy_run", {
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [
      HeavyQueueService.HeavyQueueService,
      ProjectService.ProjectService,
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
    ],
    description:
      "Run a heavy job (full tests, typechecks, builds, installs) through the shared heavy-job queue so only one heavy job runs at a time. Do not use for git push or other light commands. Pass argv without shell interpolation; cwd defaults to the calling thread's worktree or project root.",
    parameters: HeavyQueueRunInput,
    success: HeavyQueueRunResult,
  })
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileWorktreeWorkflowOff),
  Tool.make("t3_heavy_status", {
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [HeavyQueueService.HeavyQueueService],
    description:
      "Inspect the shared heavy-job queue: lock state, current holder, and waiting jobs.",
    success: HeavyQueueStatus,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileWorktreeWorkflowOff),
);
