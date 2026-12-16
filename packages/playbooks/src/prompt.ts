import type { PlaybookId } from "@t3tools/contracts";

import { PLAYBOOKS } from "./registry.ts";

// `serializeComposerFileLink` encodes `)` in the path, so the first `)` closes the link.
const linkPattern = (playbook: PlaybookId) =>
  new RegExp(`\\[${PLAYBOOKS[playbook].fileName.replaceAll(".", "\\.")}\\]\\([^)]*\\)`, "g");

/** The playbook a draft follows while its message links that playbook's file. */
export function linkedPlaybook(prompt: string): PlaybookId | null {
  return (
    Object.values(PLAYBOOKS).find((playbook) => linkPattern(playbook.id).test(prompt))?.id ?? null
  );
}

/** Points each link to `playbook`'s file in `prompt` at the file `preparedPrompt` links. */
export function replacePlaybookLink(
  prompt: string,
  preparedPrompt: string,
  playbook: PlaybookId,
): string {
  const link = preparedPrompt.match(linkPattern(playbook))?.[0];
  return link === undefined ? prompt : prompt.replace(linkPattern(playbook), () => link);
}
