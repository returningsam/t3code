import type { PlaybookId } from "@t3tools/contracts/playbooks";

import { type Playbook, PLAYBOOKS } from "./registry.ts";

const MANAGED_KEY = "t3-code-managed";
const VERSION_KEY = "t3-code-version";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
// Only the two-space children `markerLines` writes: a deeper key or a re-indented block is not T3 Code's.
const METADATA_PATTERN = /^metadata:[ \t]*\r?\n((?: {2}\S.*(?:\r?\n|$))+)/m;
const metadataValuePattern = (key: string) =>
  new RegExp(`^ {2}${key}:[ \\t]*"?([A-Za-z0-9_-]+)"?[ \\t]*\\r?$`, "m");
const MANAGED_PATTERN = metadataValuePattern(MANAGED_KEY);
const VERSION_PATTERN = metadataValuePattern(VERSION_KEY);

export interface ManagedFileMarker {
  /** A playbook id on a skill's files, or the agent's own name on a reviewer agent. */
  readonly managed: string;
  readonly version: string;
}

/** The marker T3 Code wrote into a file's frontmatter, or `undefined` for a file it did not write. */
export function readManagedMarker(contents: string): ManagedFileMarker | undefined {
  const metadata = METADATA_PATTERN.exec(FRONTMATTER_PATTERN.exec(contents)?.[1] ?? "")?.[1];
  if (metadata === undefined) return undefined;
  const managed = MANAGED_PATTERN.exec(metadata)?.[1];
  const version = VERSION_PATTERN.exec(metadata)?.[1];
  return managed === undefined || version === undefined ? undefined : { managed, version };
}

/** The playbook whose skill a marker belongs to, or `undefined` for an agent or an unknown id. */
export function managedPlaybook(marker: ManagedFileMarker | undefined): PlaybookId | undefined {
  return marker !== undefined && Object.hasOwn(PLAYBOOKS, marker.managed)
    ? (marker.managed as PlaybookId)
    : undefined;
}

const markerLines = (managed: string, version: string) =>
  `metadata:\n  ${MANAGED_KEY}: ${managed}\n  ${VERSION_KEY}: "${version}"`;

const SKILL_INVOCATION_NOTE =
  'The message that invoked this skill, with any text after its command, is "the message that linked this file" below.';

interface PlaybookSkillFile {
  /** Path under the skill's folder, with `/` separators. */
  readonly relativePath: string;
  readonly contents: string;
}

/** What a playbook skill's content version hashes: every file as written, with the version blank. */
export function playbookSkillDigestSource(playbook: Playbook, main: string): string {
  return JSON.stringify(renderPlaybookSkill({ playbook, main, version: "" }));
}

/**
 * A playbook as a provider skill: its reference files, then `SKILL.md`.
 * `SKILL.md` is last so a writer that stops early leaves the old version marked on it.
 */
export function renderPlaybookSkill(input: {
  readonly playbook: Playbook;
  /** The main text of the skill copy, which differs from the linked file only in its preamble. */
  readonly main: string;
  readonly version: string;
}): readonly PlaybookSkillFile[] {
  const { playbook, main, version } = input;
  const marker = markerLines(playbook.id, version);
  return [
    ...(playbook.references ?? []).map((ref) => ({
      relativePath: `references/${ref.fileName}`,
      contents: `---\n${marker}\n---\n\n${ref.text}`,
    })),
    {
      relativePath: "SKILL.md",
      contents: `---\nname: ${playbook.command}\ndescription: ${JSON.stringify(playbook.description)}\n${marker}\n---\n\n${SKILL_INVOCATION_NOTE}\n\n${main}`,
    },
  ];
}

const REVIEWER_AGENT_BODY = `You review one lens of a code change. The task prompt gives you the worktree, a brief of the change, the diff command, and your lens. Stay read-only, stay on your lens, and report findings in the format the prompt asks for.

If a command is declined and you are told to continue without it, do not retry it or work around it. Review from what you can read, and name the declined command in your report.
`;

const REVIEWER_AGENTS = [
  {
    name: "herd-reviewer-medium",
    description:
      "Read-only reviewer for the conventions lens of the /herd-review and /implement skills, or a lone reviewer on docs, copy, or config with no logic.",
    model: "sonnet",
    effort: "medium",
  },
  {
    name: "herd-reviewer-high",
    description:
      "Read-only reviewer for the correctness, regressions, and subsystem lenses of the /herd-review and /implement skills.",
    model: "sonnet",
    effort: "high",
  },
  {
    name: "herd-reviewer-xhigh",
    description:
      "Read-only reviewer for the risk-flag lenses of the /herd-review and /implement skills, such as auth, migrations, concurrency, public API changes, or money.",
    model: "opus",
    effort: "xhigh",
  },
] as const;

/** The playbooks whose terminal companion launches the reviewer agents. */
export const REVIEWER_AGENT_PLAYBOOKS: readonly PlaybookId[] = ["implement", "review"];

export function reviewerAgentDigestSource(): string {
  return JSON.stringify(renderReviewerAgents(""));
}

interface ReviewerAgentFile {
  readonly name: string;
  readonly fileName: string;
  readonly contents: string;
}

/** Claude Code subagent definitions for the reviewers, with every editing tool blocked. */
export function renderReviewerAgents(version: string): readonly ReviewerAgentFile[] {
  return REVIEWER_AGENTS.map((agent) => ({
    name: agent.name,
    fileName: `${agent.name}.md`,
    contents: `---\nname: ${agent.name}\ndescription: ${JSON.stringify(agent.description)}\nmodel: ${agent.model}\neffort: ${agent.effort}\ndisallowedTools: Edit, Write, NotebookEdit, Agent\n${markerLines(agent.name, version)}\n---\n\n${REVIEWER_AGENT_BODY}`,
  }));
}
