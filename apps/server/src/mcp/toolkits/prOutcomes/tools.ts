import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PrOutcomeRecordInput, PrOutcomeRecordResult } from "@t3tools/contracts/prOutcomes";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PrOutcomes from "../../../prOutcomes/PrOutcomes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const PrOutcomesToolkit = Toolkit.make(
  Tool.make("record_pr_outcome", {
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [
      PrOutcomes.PrOutcomes,
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
    ],
    description:
      "Record a PR metric for the Usage page's PR outcomes. `dispatch`: the provider and model a coordinator picked for a PR, and why. `review`: one review's findings per reviewer. `pr_outcome`: a PR event, such as opened, fix_round, or merged.",
    parameters: PrOutcomeRecordInput,
    success: PrOutcomeRecordResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileWorktreeWorkflowOff),
);
