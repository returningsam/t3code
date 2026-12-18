/** Shared prompt blocks and types reused across built-in playbooks. */

export interface PlaybookReference {
  /** Plain markdown basename written under `references/` beside the main playbook file. */
  readonly fileName: string;
  readonly text: string;
}

export function t3LauncherNote(stopWhenMissing = false): string {
  const base =
    "Run every `t3` command as `~/.t3/bin/t3`; if missing and `command -v t3` finds `t3`, use `t3` instead.";
  return stopWhenMissing
    ? `${base} If neither exists, stop and say the T3 Code CLI is not installed.`
    : base;
}

export function noT3FilesNote(extra?: string): string {
  const items = extra ? `${extra}, ` : "";
  return `Never copy this playbook into a repo or commit ${items}\`t3.json\`, \`.t3/\`, or other T3 Code state; leave them unstaged.`;
}

export function heavyJobsSection(options?: { readonly includeWorktreeCwd?: boolean }): string {
  const cwdHint = options?.includeWorktreeCwd
    ? ' (pass `cwd: "<worktree path>"` whenever working in a worktree different from this thread\'s checkout, including after `~/.t3/bin/t3 worktree new`)'
    : "";
  return `## Heavy jobs

Queue the verification command and any full test suite, typecheck, lint, build, or install. Keep \`git push\`, 1-2 targeted test files, and other light commands outside the queue. Never wrap a dev server.

Use \`t3_heavy_run\`${cwdHint}. When missing or refused, run \`~/.t3/bin/t3 run --queue heavy -- <command>\`. With \`&&\` or \`;\`, prefix each heavy command (\`cd <dir> && ~/.t3/bin/t3 run --queue heavy -- <command>\`). Run in the background and wait; on timeout, retry through the heavy queue, never without it.

Run directly only when neither \`t3_heavy_run\` nor the \`t3\` CLI exists (\`~/.t3/bin/t3\` is missing and \`command -v t3\` finds nothing). A refused \`t3_heavy_run\` call means \`~/.t3/bin/t3 run --queue heavy\`, never a direct run.`;
}

export const RESOLVE_CONTAINER_AND_MAIN =
  "If `main/.git` exists in the current directory, `<main>` is `<cwd>/main`; otherwise run `git rev-parse --path-format=absolute --git-common-dir` and set `<main>` to its parent. When `basename <main>` is `main` and its parent is outside a Git work tree, `<container>` is the parent of `<main>`.";

export const RESOLVE_BASE_BRANCH_BODY =
  "the integration branch named in `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`, else the default branch from `git symbolic-ref --short refs/remotes/origin/HEAD` (strip `origin/`). If unset, resolve `<owner>/<repo>` from `git remote get-url origin` and run `gh repo view -R <owner>/<repo> --json defaultBranchRef -q .defaultBranchRef.name`.";

export const REFERENCES_DIR_NOTE =
  "Paths starting with `references/` live in the `references/` folder beside this playbook file (not in the repository). Read one only when its trigger applies.";

const T3_TOOLS_PRESENT_NOTE =
  "T3 Code's tools are present when the session lists `delegate_task`, `t3_thread_send`, or T3 Code's `tool_search`; some sessions reach the rest only through `tool_search` and `tool_call`.";

const ENVIRONMENT_FILE_USE =
  "alongside the steps below: where it names a tool or command for a step, use that one.";

/** Opens the copy T3 Code links in a thread, where its tools are always present. */
export const LINKED_ENVIRONMENT_PREAMBLE = `**Environment file.** Read \`references/t3.md\` now. It lives in the \`references/\` folder beside this file, not in the repository. Follow it ${ENVIRONMENT_FILE_USE}`;

/** Opens an installed skill, which runs in a T3 Code thread or in a plain terminal session. */
export const SKILL_ENVIRONMENT_PREAMBLE = `**Environment file.** If T3 Code's tools are present in this session, read \`references/t3.md\` now; otherwise read \`references/terminal.md\` now. ${T3_TOOLS_PRESENT_NOTE} Both files live in the \`references/\` folder beside this file, not in the repository. Follow the one you read ${ENVIRONMENT_FILE_USE}`;

/** Opens an installed skill that only runs with T3 Code's thread tools. */
export const SKILL_NEEDS_T3_PREAMBLE = `**Environment check.** This playbook needs T3 Code's tools. ${T3_TOOLS_PRESENT_NOTE} If they are not present in this session, read \`references/terminal.md\` in the \`references/\` folder beside this file and do what it says instead of the steps below.`;

export const TERMINAL_INTRO =
  "T3 Code's tools are not available in this session. Wherever the main playbook names one, use what this file says instead. The `t3` command line tool still works here, so worktree, heavy queue, and screenshots commands run as written.";
