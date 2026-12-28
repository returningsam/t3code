import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";

import { environmentPresentations } from "../../state/presentation";
import { METRIC_OPTIONS, type UsageMetric } from "./usageShortcuts";

/** PR outcomes follow each environment's Labs worktree workflow switch. */
export function useHasPrOutcomes() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return (environmentId: EnvironmentId) =>
    presentations.get(environmentId)?.serverConfig?.settings.worktreeWorkflowEnabled === true;
}

/**
 * The Usage page's tabs, with PR outcomes only while a selected environment has them on. A saved
 * PR outcomes tab shows cost meanwhile, and comes back when one does.
 */
export function usePrOutcomesTab(
  savedMetric: UsageMetric,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const hasPrOutcomes = useHasPrOutcomes();
  const available = Array.from(presentations.keys()).some(
    (environmentId) =>
      (selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId)) &&
      hasPrOutcomes(environmentId),
  );
  return {
    metric: savedMetric === "outcomes" && !available ? ("cost" as const) : savedMetric,
    metricOptions: available
      ? METRIC_OPTIONS
      : METRIC_OPTIONS.filter((option) => option.value !== "outcomes"),
  };
}
