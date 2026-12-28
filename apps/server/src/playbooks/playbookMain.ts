import type { PlaybookId } from "@t3tools/contracts/playbooks";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { coordinateSettingsSection } from "@t3tools/playbooks/coordinateSettings";
import { type PlaybookCopy, PLAYBOOKS, playbookMainText } from "@t3tools/playbooks/registry";
import { reviewSettingsSection } from "@t3tools/playbooks/reviewSettings";

/** What a Coordinate copy tells the coordinator to start its helper threads with; null for a playbook that is off. */
export interface CoordinatePrompts {
  readonly implementPrompt: string | null;
  readonly screenshotsPrompt: string | null;
}

const NO_COORDINATE_PROMPTS: CoordinatePrompts = { implementPrompt: null, screenshotsPrompt: null };

/**
 * The main text of a copy of a playbook under `settings`: its preamble, the built-in or edited
 * instructions, and the sections settings add. The linked file and the provider skill both
 * render here and differ only in the preamble, so their instructions cannot drift.
 */
export function renderPlaybookMain(
  settings: ServerSettings,
  playbookId: PlaybookId,
  copy: PlaybookCopy,
  coordinatePrompts: CoordinatePrompts = NO_COORDINATE_PROMPTS,
): string {
  const playbook = PLAYBOOKS[playbookId];
  const instructions = (settings.playbooks[playbookId].instructions ?? playbook.text).trimEnd();
  if (playbookId === "screenshots" || playbookId === "clean") {
    return playbookMainText(playbook, `${instructions}\n`, copy);
  }
  if (playbookId === "coordinate") {
    const section = coordinateSettingsSection({
      coordinate: settings.coordinate,
      ...coordinatePrompts,
    });
    return playbookMainText(playbook, `${instructions}\n\n${section}`, copy);
  }
  const reviewSettings = reviewSettingsSection(settings.playbooks.reviewers, { sizing: "risk" });
  const companion =
    playbookId === "implement" && !settings.playbooks.screenshots.enabled
      ? [
          "",
          "## Companion playbooks",
          "",
          "- Screenshots playbook: turned off in Settings. Do not launch or message a screenshot generator thread; put any drafted screenshot request in the report and ask the user to enable it under Settings -> Labs -> Worktree workflow.",
          "",
        ].join("\n")
      : "";
  return playbookMainText(playbook, `${instructions}\n\n${reviewSettings}${companion}`, copy);
}
