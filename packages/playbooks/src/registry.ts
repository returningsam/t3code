import type { PlaybookId } from "@t3tools/contracts";

import { IMPLEMENT_PLAYBOOK } from "./implement.ts";

export interface Playbook {
  readonly id: PlaybookId;
  readonly fileName: string;
  readonly text: string;
}

export const PLAYBOOKS = {
  implement: { id: "implement", fileName: "implement-playbook.md", text: IMPLEMENT_PLAYBOOK },
} as const satisfies Record<PlaybookId, Playbook>;
