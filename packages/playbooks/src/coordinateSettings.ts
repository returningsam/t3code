import type { CoordinateSettings } from "@t3tools/contracts/coordinate";

/** The section the Coordinate playbook ends with: configured limits and prepared companion prompts. */
export function coordinateSettingsSection(input: {
  readonly coordinate: CoordinateSettings;
  readonly implementPrompt: string | null;
  readonly screenshotsPrompt: string | null;
}): string {
  const { concurrency, maxFixRounds } = input.coordinate;
  const threadCount =
    concurrency === 1 ? "1 pull request thread" : `${concurrency} pull request threads`;
  const fixRounds =
    maxFixRounds === 0
      ? "0 per pull request (ask the user before starting the first fix round)."
      : `${maxFixRounds} per pull request before asking the user.`;
  const implementLine =
    input.implementPrompt === null
      ? "- Implement playbook: turned off in Settings. Ask the user to enable it under Settings -> Labs -> Worktree workflow and pick `/coordinate` again before launching PR threads."
      : `- Implement playbook: start every PR thread brief with:\n  ${input.implementPrompt}`;
  const screenshotsLine =
    input.screenshotsPrompt === null
      ? "- Screenshots playbook: turned off in Settings. Ask the user to enable it under Settings -> Labs -> Worktree workflow and pick `/coordinate` again before starting a screenshot generator thread."
      : `- Screenshots playbook: start a new screenshot generator helper thread's first message with:\n  ${input.screenshotsPrompt}`;
  return [
    "## Coordinate settings",
    "",
    `- Default concurrency: ${threadCount} running at once.`,
    `- Max automatic fix rounds: ${fixRounds}`,
    implementLine,
    screenshotsLine,
    "",
  ].join("\n");
}
