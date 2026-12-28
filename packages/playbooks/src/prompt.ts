import type { PlaybookId } from "@t3tools/contracts/playbooks";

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
  coordinate: linkPatterns(PLAYBOOKS.coordinate.fileName),
  clean: linkPatterns(PLAYBOOKS.clean.fileName),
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

const PLAYBOOK_BY_COMMAND = new Map<string, PlaybookId>(
  Object.values(PLAYBOOKS).map((playbook) => [playbook.command.toLowerCase(), playbook.id]),
);
const PLAYBOOK_COMMAND_ALTERNATION = Object.values(PLAYBOOKS)
  .map((playbook) => playbook.command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .toSorted((left, right) => right.length - left.length)
  .join("|");
const LEADING_PLAYBOOK_COMMAND = new RegExp(
  `^\\s*([/$])(${PLAYBOOK_COMMAND_ALTERNATION})(?=\\s|$)[^\\S\\r\\n]*([\\s\\S]*)$`,
  "i",
);

/** Parses a leading `/command` or `$command` playbook invocation, or returns `null`. */
export function parsePlaybookCommand(text: string): {
  readonly playbook: PlaybookId;
  readonly sigil: "/" | "$";
  readonly command: string;
  readonly rest: string;
} | null {
  const match = text.match(LEADING_PLAYBOOK_COMMAND);
  const sigil = match?.[1];
  const command = match?.[2]?.toLowerCase();
  if ((sigil !== "/" && sigil !== "$") || command === undefined) return null;
  const playbook = PLAYBOOK_BY_COMMAND.get(command);
  return playbook === undefined ? null : { playbook, sigil, command, rest: match?.[3] ?? "" };
}

/** Joins a prepared playbook prompt with the trailing text from `parsePlaybookCommand`. */
export function formatPreparedPlaybookCommand(preparedPrompt: string, rest: string): string {
  const trimmed = preparedPrompt.trimEnd();
  if (rest.length === 0) return trimmed;
  return rest.startsWith("\n") || rest.startsWith("\r")
    ? `${trimmed}${rest}`
    : `${trimmed} ${rest}`;
}
