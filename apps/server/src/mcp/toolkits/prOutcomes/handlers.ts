import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as PrOutcomes from "../../../prOutcomes/PrOutcomes.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { PrOutcomesToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(PrOutcomesToolkit, {
  record_pr_outcome: McpToolAccess.writes(
    (input) =>
      PrOutcomes.PrOutcomes.pipe(
        Effect.flatMap((prOutcomes) => prOutcomes.record(input)),
        Effect.catchTags({
          PrOutcomeStoreError: (error) =>
            Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
            ),
          PrOutcomesOffError: (error) =>
            Effect.fail(
              new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
            ),
        }),
      ),
    { linkedCallers: { refused: "record PR outcomes here" } },
  ),
});
