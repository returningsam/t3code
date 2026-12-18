import type { PlaybookId } from "@t3tools/contracts";

import { CLEAN_PLAYBOOK } from "./clean.ts";
import { COORDINATE_PLAYBOOK } from "./coordinate.ts";
import { COORDINATE_REFERENCES } from "./coordinateReferences.ts";
import { IMPLEMENT_PLAYBOOK } from "./implement.ts";
import { IMPLEMENT_REFERENCES } from "./implementReferences.ts";
import { REVIEW_PLAYBOOK } from "./review.ts";
import { SCREENSHOTS_PLAYBOOK } from "./screenshots.ts";
import type { PlaybookReference } from "./shared.ts";

export type { PlaybookReference };

export interface Playbook {
  readonly id: PlaybookId;
  readonly command: string;
  readonly fileName: string;
  readonly text: string;
  readonly references?: readonly PlaybookReference[];
}

export const PLAYBOOKS = {
  implement: {
    id: "implement",
    command: "implement",
    fileName: "implement-playbook.md",
    text: IMPLEMENT_PLAYBOOK,
    references: IMPLEMENT_REFERENCES,
  },
  review: {
    id: "review",
    command: "herd-review",
    fileName: "review-playbook.md",
    text: REVIEW_PLAYBOOK,
  },
  screenshots: {
    id: "screenshots",
    command: "screenshots",
    fileName: "screenshots-playbook.md",
    text: SCREENSHOTS_PLAYBOOK,
  },
  coordinate: {
    id: "coordinate",
    command: "coordinate",
    fileName: "coordinate-playbook.md",
    text: COORDINATE_PLAYBOOK,
    references: COORDINATE_REFERENCES,
  },
  clean: {
    id: "clean",
    command: "clean",
    fileName: "clean-playbook.md",
    text: CLEAN_PLAYBOOK,
  },
} as const satisfies Record<PlaybookId, Playbook>;
