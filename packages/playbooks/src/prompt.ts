import type { PlaybookId } from "@t3tools/contracts";

import { PLAYBOOKS } from "./registry.ts";

// `serializeComposerFileLink` encodes `)` in the path, so the first `)` closes the link.
// `replace` resets a global pattern's `lastIndex`, so sharing these is safe.
const linkPatterns = (fileName: string) => {
  const source = `\\[${fileName.replaceAll(".", "\\.")}\\]\\([^)]*\\)`;
  return { first: new RegExp(source), all: new RegExp(source, "g") };
};
const LINK_PATTERNS: Record<PlaybookId, ReturnType<typeof linkPatterns>> = {
  implement: linkPatterns(PLAYBOOKS.implement.fileName),
  review: linkPatterns(PLAYBOOKS.review.fileName),
  screenshots: linkPatterns(PLAYBOOKS.screenshots.fileName),
};

/** The playbooks a draft follows while its message links their files. */
export function linkedPlaybooks(prompt: string): PlaybookId[] {
  return Object.values(PLAYBOOKS)
    .filter((playbook) => LINK_PATTERNS[playbook.id].first.test(prompt))
    .map((playbook) => playbook.id);
}

/** Points each link to `playbook`'s file in `prompt` at the file `preparedPrompt` links. */
export function replacePlaybookLink(
  prompt: string,
  preparedPrompt: string,
  playbook: PlaybookId,
): string {
  const patterns = LINK_PATTERNS[playbook];
  const link = preparedPrompt.match(patterns.first)?.[0];
  return link === undefined ? prompt : prompt.replace(patterns.all, () => link);
}
