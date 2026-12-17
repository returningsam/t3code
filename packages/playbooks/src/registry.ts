import type { PlaybookId } from "@t3tools/contracts";

import { IMPLEMENT_PLAYBOOK } from "./implement.ts";
import { REVIEW_PLAYBOOK } from "./review.ts";

export interface Playbook {
  readonly id: PlaybookId;
  readonly command: string;
  readonly fileName: string;
  readonly text: string;
}

export const PLAYBOOKS = {
  implement: {
    id: "implement",
    command: "implement",
    fileName: "implement-playbook.md",
    text: IMPLEMENT_PLAYBOOK,
  },
  review: {
    id: "review",
    command: "herd-review",
    fileName: "review-playbook.md",
    text: REVIEW_PLAYBOOK,
  },
} as const satisfies Record<PlaybookId, Playbook>;
