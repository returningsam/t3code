import { noT3FilesNote, RESOLVE_CONTAINER_AND_MAIN, t3LauncherNote } from "./shared.ts";

/** Finds stale worktrees in one repository, removes the merged ones, and asks the user which of the rest to remove. */
export const CLEAN_PLAYBOOK = `# Clean playbook

Clean up worktrees in this thread's repository: gather facts, bucket every worktree, remove merged ones via \`~/.t3/bin/t3 worktree gc\`, ask about the rest in this thread, and remove what the user picks.

Authorized without asking: \`git fetch --prune\`, \`git worktree prune\`, \`~/.t3/bin/t3 worktree gc\` (clean, idle 1h, not in use), removing user-selected worktrees via \`~/.t3/bin/t3 worktree rm\` or \`git worktree remove\`, and deleting their branches per step 5. Nothing else: no pushes, commits, edits inside a worktree, or changes to the branch checked out in \`main/\`. ${noT3FilesNote()}

${t3LauncherNote(true)} Everything happens in this chat thread; never open a new view, page, or artifact.

## 1. Gather

${RESOLVE_CONTAINER_AND_MAIN}
Read \`worktreeBranchPrefix\` from \`<container>/t3.json\`, stripping leading/trailing \`/\` (default \`wt\`), as \`<prefix>\`. Resolve \`<owner>/<repo>\` from \`git -C <main> remote get-url origin\` and pass \`-R <owner>/<repo>\` to every \`gh\` command. Run:

\`\`\`bash
git -C <main> fetch -q --prune origin
git -C <main> worktree prune -v
git -C <main> worktree list --porcelain
git -C <main> symbolic-ref -q --short refs/remotes/origin/HEAD   # <default>, or origin/main when unset
\`\`\`

Report what \`worktree prune\` removed.

Run \`cd <main> && ~/.t3/bin/t3 worktree gc --dry-run\`. Exit 3 means not container layout: relay its message, skip \`<prefix>/\` buckets, and continue with legacy worktrees below. Any other non-zero exit: relay its message and stop. It prints nothing for unlocked unmerged worktrees. Lines start with \`<container name>: \` followed by:

- \`would remove <dir name> (<prefix>/<branch>, <reason>)\`: \`merged into <default>\` or \`PR #<n> merged\`.
- \`skipped <dir name> (<prefix>/<branch>): <reason>\`: locked (merged or not), merged PR head unavailable locally, or merge reason plus blocker (uncommitted changes, files hidden from \`git status\`, \`git status\` failed, active in the last hour, lsof failed, or in use by named processes).
- \`would delete branch <branch> (in PR #<n>)\` or \`kept branch <branch>: checked out in <path>\`.
- \`gh failed (...): skipping squash-merge checks\`: note this in the report.

Never remove or offer this thread's own worktree (\`git rev-parse --show-toplevel\` in a linked worktree). If the dry run lists it under \`would remove\`, skip running \`gc\` in step 3, say so, and tell the user to run \`/clean\` from \`main/\` or the container.

Skip \`<main>\`, this thread's worktree, paths ending in \`shots-runner\`, and worktrees \`gc\` would remove. For each remaining worktree, collect:

- **Branch.** Detached or not on \`<prefix>/\` means legacy/foreign (often \`.claude/worktrees/\`); \`~/.t3/bin/t3 worktree rm\` will not take it (see step 5).
- **Dirty.** \`git -C <dir> status --porcelain\`, split into tracked changes and untracked files; keep paths.
- **Unique commits.** \`git -C <main> log --oneline <prefix>/<branch> --not <branch> origin/<branch> <default>\` (drop missing refs). Note \`~/.t3/bin/t3 worktree rm\` is stricter and may still refuse.
- **PR.** \`gh pr list --head <branch> --state all --json number,state,url,headRefOid,mergedAt -R <owner>/<repo>\`. If \`gh\` is missing or unauthenticated, omit this column and say so.
- **Post-merge commits.** For a \`MERGED\` PR whose \`headRefOid\` exists locally: \`git -C <main> rev-list --count <headRefOid>..<prefix>/<branch>\`.
- **Last activity.** \`git -C <main> log -1 --format=%cr <prefix>/<branch>\` and directory mtime.
- **In use.** Processes with cwd inside \`<dir>\`:

  \`\`\`bash
  lsof -a -d cwd -Fcn 2>/dev/null | awk -v d="$(cd <dir> && pwd -P)" \\
    '/^c/ {c = substr($0, 2)} /^n/ {p = substr($0, 2); if (p == d || index(p, d "/") == 1) print c}' | sort -u
  \`\`\`

## 2. Classify

- **Merged.** Every worktree \`gc --dry-run\` would remove; removed without asking in step 3.
- **Safe to remove.** Clean, no unique commits, no merge found.
- **Needs a decision** (show reason for each): every worktree \`gc\` skipped (show locked ones but never offer them); dirty in any way (list paths); unique commits with no PR or \`CLOSED\` PR (list commits); \`MERGED\` PR with commits after \`headRefOid\` (list them); every legacy/foreign worktree (path, branch or detached \`HEAD\`, dirty state).
- **Keep.** PR \`OPEN\` or activity within the last 3 days. Show but do not offer unless asked. Keep wins over Safe to remove and Needs a decision; keep dirty paths, unique commits, or \`gc\` skip reason in the reason column.

## 3. Remove the merged worktrees

Run \`cd <main> && ~/.t3/bin/t3 worktree gc\` unless step 1 skipped it. Compare \`removed\` lines with the dry run: move any kept worktree back to Needs a decision with its new reason, and report any removed worktree not in the dry run.

## 4. Ask

Print one compact table per non-empty bucket (Merged included): directory name, branch, PR link, last activity, bucket reason, and in-use warning naming found processes.

Ask which worktrees to remove in this thread: one multi-select question for Safe to remove and one for Needs a decision (\`AskUserQuestion\` with \`multiSelect: true\`, or provider equivalent). With more than 4 worktrees in a bucket, offer "All of them", "None", and "Let me list them" instead of one option per worktree. Without such a tool, or after "Let me list them", print a numbered list per bucket and ask for numbers, \`all\`, or \`none\`.

For every picked worktree where step 1 found work (dirty paths, unique commits, or post-merge commits), state what removing it drops. If unclear for any worktree, ask once more before removing it.

## 5. Remove the picked worktrees

For each selected \`<prefix>/\` worktree, run from \`<main>\`:

\`\`\`bash
~/.t3/bin/t3 worktree rm <branch>            # no work found, or gc reason starts "merged into"
~/.t3/bin/t3 worktree rm --merged <branch>   # gc reason starts "PR #<n> merged"
~/.t3/bin/t3 worktree rm -f <branch>         # step 1 found work and user chose to drop it
\`\`\`

\`--merged\` skips only the unique-commit check (still refuses dirty trees). Pass \`-f\` only when step 1 found work and the user picked it knowing what it drops; every other pick (including skipped only for activity or a running process) uses the plain or \`--merged\` form. On refusal, report the message and move on; never retry with \`-f\`. If no worktree has the branch checked out, report it as already gone.

For a selected legacy/foreign worktree, run \`git -C <main> worktree remove <dir>\` (\`--force\` under the same rule as \`-f\`), then \`git -C <main> branch -d <branch>\` (\`-D\` only when the user chose to drop work).

## 6. Report

Summarize in a few lines: what was removed, kept and why, and failures with tool output. If \`<main>/.claude/worktrees/\` or \`<container>/.claude/worktrees/\` is now empty, say it can be deleted.
`;
