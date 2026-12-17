import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerCommandItem } from "./ComposerCommandMenu";
import {
  playbookCommandMatchesQuery,
  searchSlashCommandItems,
  slashCommandItemsForPromptPosition,
} from "./composerSlashCommandSearch";

type SlashSearchItem = Extract<
  ComposerCommandItem,
  { type: "slash-command" | "provider-slash-command" | "skill" | "playbook" }
>;

const ITEMS: ReadonlyArray<SlashSearchItem> = [
  {
    id: "slash:model",
    type: "slash-command",
    command: "model",
    label: "/model",
    description: "Switch response model",
  },
  {
    id: "slash:clear",
    type: "slash-command",
    command: "clear",
    label: "/clear",
    description: "Start a fresh session",
  },
  {
    id: "playbook:implement",
    type: "playbook",
    playbook: "implement",
    label: `/${PLAYBOOKS.implement.command}`,
    description: "Implement a change and open a pull request",
  },
  {
    id: "playbook:review",
    type: "playbook",
    playbook: "review",
    label: `/${PLAYBOOKS.review.command}`,
    description: "Review changes or a pull request with independent reviewers",
  },
  {
    id: "playbook:screenshots",
    type: "playbook",
    playbook: "screenshots",
    label: `/${PLAYBOOKS.screenshots.command}`,
    description: "Capture, diff, and attach pull request screenshots",
  },
  {
    id: "playbook:coordinate",
    type: "playbook",
    playbook: "coordinate",
    label: `/${PLAYBOOKS.coordinate.command}`,
    description: "Plan and coordinate pull requests across multiple threads",
  },
];

describe("composerSlashCommandSearch", () => {
  it("matches playbooks by PLAYBOOKS[id].command", () => {
    expect(PLAYBOOKS.review.command).toBe("herd-review");
    expect(searchSlashCommandItems(ITEMS, PLAYBOOKS.review.command).map((item) => item.id)).toEqual(
      ["playbook:review"],
    );
    expect(
      searchSlashCommandItems(ITEMS, PLAYBOOKS.review.command.slice(0, 3)).map((item) => item.id),
    ).toEqual(["playbook:review"]);
    expect(
      searchSlashCommandItems(ITEMS, PLAYBOOKS.implement.command).map((item) => item.id),
    ).toEqual(["playbook:implement"]);
    expect(PLAYBOOKS.screenshots.command).toBe("screenshots");
    expect(
      searchSlashCommandItems(ITEMS, PLAYBOOKS.screenshots.command).map((item) => item.id),
    ).toEqual(["playbook:screenshots"]);
    expect(searchSlashCommandItems(ITEMS, "screen").map((item) => item.id)).toEqual([
      "playbook:screenshots",
    ]);
    expect(PLAYBOOKS.coordinate.command).toBe("coordinate");
    expect(
      searchSlashCommandItems(ITEMS, PLAYBOOKS.coordinate.command).map((item) => item.id),
    ).toEqual(["playbook:coordinate"]);
    expect(searchSlashCommandItems(ITEMS, "coord").map((item) => item.id)).toEqual([
      "playbook:coordinate",
    ]);
  });

  it("keeps playbooks available mid-prompt", () => {
    expect(slashCommandItemsForPromptPosition(ITEMS, false).map((item) => item.id)).toEqual([
      "slash:model",
      "playbook:implement",
      "playbook:review",
      "playbook:screenshots",
      "playbook:coordinate",
    ]);
  });

  it("lists every item for an empty / query", () => {
    const all = ITEMS.map((item) => item.id);
    expect(searchSlashCommandItems(ITEMS, "").map((item) => item.id)).toEqual(all);
    expect(searchSlashCommandItems(ITEMS, "/").map((item) => item.id)).toEqual(all);
  });

  it("matches playbooks for an empty $ query and for a typed prefix", () => {
    for (const { command } of Object.values(PLAYBOOKS)) {
      expect(playbookCommandMatchesQuery(command, "")).toBe(true);
    }
    expect(playbookCommandMatchesQuery(PLAYBOOKS.review.command, "h")).toBe(true);
    expect(playbookCommandMatchesQuery(PLAYBOOKS.review.command, "rev")).toBe(true);
    expect(playbookCommandMatchesQuery(PLAYBOOKS.review.command, "x")).toBe(false);
  });
});
