import { describe, expect, it } from "vite-plus/test";

import { coordinateSettingsSection } from "./coordinateSettings.ts";

describe("coordinateSettingsSection", () => {
  it("formats configured limits and prepared companion playbook prompts", () => {
    expect(
      coordinateSettingsSection({
        coordinate: { concurrency: 3, maxFixRounds: 2 },
        implementPrompt:
          "Read [implement-playbook.md](/state/playbooks/a/implement-playbook.md) and follow it.",
        screenshotsPrompt:
          "Read [screenshots-playbook.md](/state/playbooks/b/screenshots-playbook.md) and follow it.",
      }),
    ).toBe(
      [
        "## Coordinate settings",
        "",
        "- Default concurrency: 3 pull request threads running at once.",
        "- Max automatic fix rounds: 2 per pull request before asking the user.",
        "- Implement playbook: start every PR thread brief with:",
        "  Read [implement-playbook.md](/state/playbooks/a/implement-playbook.md) and follow it.",
        "- Screenshots playbook: start a new screenshot generator helper thread's first message with:",
        "  Read [screenshots-playbook.md](/state/playbooks/b/screenshots-playbook.md) and follow it.",
        "",
      ].join("\n"),
    );
  });

  it("handles singular concurrency, zero fix rounds, and disabled companion playbooks", () => {
    const rendered = coordinateSettingsSection({
      coordinate: { concurrency: 1, maxFixRounds: 0 },
      implementPrompt: null,
      screenshotsPrompt: null,
    });
    expect(rendered).toContain("Default concurrency: 1 pull request thread running at once.");
    expect(rendered).toContain(
      "Max automatic fix rounds: 0 per pull request (ask the user before starting the first fix round).",
    );
    expect(rendered).toContain("Implement playbook: turned off in Settings.");
    expect(rendered).toContain("Screenshots playbook: turned off in Settings.");
  });
});
