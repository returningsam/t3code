import type { PlaybookId } from "@t3tools/contracts/playbooks";

import { CLEAN_PLAYBOOK } from "./clean.ts";
import { COORDINATE_PLAYBOOK } from "./coordinate.ts";
import { COORDINATE_REFERENCES } from "./coordinateReferences.ts";
import { IMPLEMENT_PLAYBOOK } from "./implement.ts";
import { IMPLEMENT_REFERENCES } from "./implementReferences.ts";
import { REVIEW_PLAYBOOK, REVIEW_REFERENCES } from "./review.ts";
import { SCREENSHOTS_PLAYBOOK, SCREENSHOTS_REFERENCES } from "./screenshots.ts";
import {
  LINKED_ENVIRONMENT_PREAMBLE,
  type PlaybookReference,
  SKILL_ENVIRONMENT_PREAMBLE,
  SKILL_NEEDS_T3_PREAMBLE,
} from "./shared.ts";

export type { PlaybookReference };

/** A copy T3 Code links in a thread (`linked`), or one installed as a provider skill (`skill`). */
export type PlaybookCopy = "linked" | "skill";

export interface Playbook {
  readonly id: PlaybookId;
  readonly command: string;
  readonly fileName: string;
  /** What the playbook does and when to use it, for a provider skill's frontmatter. */
  readonly description: string;
  readonly text: string;
  /** Opens a written copy ahead of `text`, which a user may have replaced in Settings. */
  readonly preamble?: Partial<Record<PlaybookCopy, string>>;
  readonly references?: readonly PlaybookReference[];
}

// A linked copy only runs in a T3 Code thread, so it never asks which environment it is in:
// sessions that defer T3 Code's tools list too few of them to answer reliably.
const ENVIRONMENT_PREAMBLE = {
  linked: LINKED_ENVIRONMENT_PREAMBLE,
  skill: SKILL_ENVIRONMENT_PREAMBLE,
};

export const PLAYBOOKS = {
  implement: {
    id: "implement",
    command: "implement",
    fileName: "implement-playbook.md",
    description:
      "Implement a GitHub issue or a described change in an isolated git worktree, run independent reviews before anything is pushed, apply the confirmed findings, then open a pull request. Use when the user types /implement, or asks to fix a bug or implement an issue in a worktree and open a PR.",
    text: IMPLEMENT_PLAYBOOK,
    preamble: ENVIRONMENT_PREAMBLE,
    references: IMPLEMENT_REFERENCES,
  },
  review: {
    id: "review",
    command: "herd-review",
    fileName: "review-playbook.md",
    description:
      "Run one to five independent read-only reviews over the current branch's diff or a named pull request, triage the findings against the code, and offer to apply the confirmed ones. Use when the user types /herd-review, or asks for several independent reviews of a change before it ships.",
    text: REVIEW_PLAYBOOK,
    preamble: ENVIRONMENT_PREAMBLE,
    references: REVIEW_REFERENCES,
  },
  screenshots: {
    id: "screenshots",
    command: "screenshots",
    fileName: "screenshots-playbook.md",
    description:
      "Run a repository's screenshot generator session: capture before and after screenshots for a requested pull request, diff them, and add the visible changes to the pull request body. Use when the user types /screenshots, or another session sends a screenshot request.",
    text: SCREENSHOTS_PLAYBOOK,
    preamble: ENVIRONMENT_PREAMBLE,
    references: SCREENSHOTS_REFERENCES,
  },
  coordinate: {
    id: "coordinate",
    command: "coordinate",
    fileName: "coordinate-playbook.md",
    description:
      "Coordinate a batch of pull requests in one repository from a T3 Code thread: plan them, launch one thread per pull request, and follow them to merge. Needs T3 Code. Use when the user types /coordinate.",
    text: COORDINATE_PLAYBOOK,
    preamble: { skill: SKILL_NEEDS_T3_PREAMBLE },
    references: COORDINATE_REFERENCES,
  },
  clean: {
    id: "clean",
    command: "clean",
    fileName: "clean-playbook.md",
    description:
      "Find stale git worktrees in this repository, remove the merged ones, and ask which of the rest to remove. Use when the user types /clean.",
    text: CLEAN_PLAYBOOK,
  },
} as const satisfies Record<PlaybookId, Playbook>;

/** The main text a written copy of `playbook` carries: its preamble for that copy, then `body`. */
export function playbookMainText(playbook: Playbook, body: string, copy: PlaybookCopy): string {
  const preamble = playbook.preamble?.[copy];
  return preamble === undefined ? body : `${preamble}\n\n${body}`;
}
