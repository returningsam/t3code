/** Finds stale worktrees in one repository, removes the merged ones, and asks the user which of the rest to remove. */
export const CLEAN_PLAYBOOK = `# Clean playbook

Clean up the worktrees of the repository this thread runs in. Gather facts, sort every worktree
into a bucket, remove the merged ones, ask about the rest in this thread, then remove what the
user picks. \`~/.t3/bin/t3 worktree gc\` decides what counts as merged and removes it.

Following this playbook authorizes, without asking first: \`git fetch --prune\`,
\`git worktree prune\`, \`~/.t3/bin/t3 worktree gc\` (which removes merged worktrees that are clean,
idle for an hour, and not in use by any process), and removing the worktrees the user selects in
step 4 with \`~/.t3/bin/t3 worktree rm\` or \`git worktree remove\`, then deleting their branches
as step 5 describes. Nothing else: no pushes, no commits, no edits inside a worktree, no changes to the branch
checked out in \`main/\`, and no T3 Code files (\`t3.json\`, \`.t3/\`) committed anywhere.

Run every \`t3\` command as \`~/.t3/bin/t3\`, because agent shells may not have \`t3\` on PATH. If
\`~/.t3/bin/t3\` is missing and \`command -v t3\` finds \`t3\`, use \`t3\` instead. If neither exists,
stop and say the T3 Code CLI isn't installed.

Everything happens in this chat thread. Never open a new view, page, or artifact for it.

## 1. Gather

This thread may start in the container folder, in \`main/\`, or in a linked worktree:

- If \`main/.git\` exists in the current directory, this is the container. \`<main>\` is
  \`<current directory>/main\`.
- Otherwise run \`git rev-parse --path-format=absolute --git-common-dir\`. \`<main>\` is the parent
  of that \`.git\` directory.

\`<container>\` is the parent of \`<main>\` when \`<main>\` is named \`main\`. Read
\`worktreeBranchPrefix\` from \`<container>/t3.json\`, stripping leading and trailing \`/\`
(default \`wt\`). \`<prefix>\` below is that value. Resolve \`<owner>/<repo>\` from
\`git -C <main> remote get-url origin\` and pass \`-R <owner>/<repo>\` to every \`gh\` command so a
fork never resolves against its upstream. Then run:

\`\`\`bash
git -C <main> fetch -q --prune origin
git -C <main> worktree prune -v
git -C <main> worktree list --porcelain
git -C <main> symbolic-ref -q --short refs/remotes/origin/HEAD   # <default>, or origin/main when unset
\`\`\`

Report what \`worktree prune\` removed. Those entries pointed at directories that were already gone.

Then run \`cd <main> && ~/.t3/bin/t3 worktree gc --dry-run\`. If it exits 3, the repo isn't in the
container layout. Relay its message, skip the \`<prefix>/\` buckets, and go on with the legacy
worktrees below. On any other non-zero exit, relay its message and stop. It prints nothing about
unlocked worktrees that haven't merged. Each line starts with \`<container name>: \`, followed by one of:

- \`would remove <dir name> (<prefix>/<branch>, <reason>)\`: a merged worktree. The reason is
  \`merged into <default>\` or \`PR #<n> merged\`.
- \`skipped <dir name> (<prefix>/<branch>): <reason>\`: a worktree gc won't remove. The reason
  says it's locked (merged or not), that a merged PR's head isn't available locally, or gives the
  merge reason followed by what blocked it: uncommitted changes, files hidden from \`git status\`,
  \`git status\` failed, active in the last hour, lsof failed, or in use by named processes.
- \`would delete branch <branch> (in PR #<n>)\` or \`kept branch <branch>: checked out in <path>\`:
  what happens to \`<branch>\` in \`main/\` after a squash merge.
- \`gh failed (...): skipping squash-merge checks\`: gc couldn't check squash merges. Say so in
  the report.

This thread's own worktree is never removed or offered, whatever gc says about it. When this
thread runs in a linked worktree, \`git rev-parse --show-toplevel\` prints it. If the dry run lists
it under \`would remove\`, don't run gc for real in step 3. Say so, and tell the user to run
\`/clean\` from \`main/\` or the container to remove the Merged bucket.

Skip the main checkout, this thread's worktree, any worktree whose path ends in \`shots-runner\`
(the screenshot generator's runner), and every worktree gc would remove. For each other worktree,
collect:

- **Branch.** From the \`branch\` line. A detached worktree, or one not on a \`<prefix>/\` branch, is
  a legacy or foreign worktree (often under \`.claude/worktrees/\`). \`~/.t3/bin/t3 worktree rm\`
  won't take it; see step 5.
- **Dirty.** \`git -C <dir> status --porcelain\`, split into tracked changes and untracked files.
  Keep the paths for the table.
- **Unique commits.** Commits on \`<prefix>/<branch>\` that aren't on \`<branch>\`,
  \`origin/<branch>\`, or \`<default>\`:
  \`git -C <main> log --oneline <prefix>/<branch> --not <branch> origin/<branch> <default>\`
  (drop refs that don't exist). \`~/.t3/bin/t3 worktree rm\` makes a stricter check, so it may
  still refuse a worktree this finds nothing for.
- **PR.** \`gh pr list --head <branch> --state all --json number,state,url,headRefOid,mergedAt -R <owner>/<repo>\`.
  If \`gh\` isn't installed or authenticated, leave this column out and say so.
- **Post-merge commits.** For a \`MERGED\` PR whose \`headRefOid\` exists locally,
  \`git -C <main> rev-list --count <headRefOid>..<prefix>/<branch>\`.
- **Last activity.** \`git -C <main> log -1 --format=%cr <prefix>/<branch>\` and the directory's
  modification time.
- **In use.** Processes whose working directory is \`<dir>\` or a folder inside it, matched the
  way gc matches them:

  \`\`\`bash
  lsof -a -d cwd -Fcn 2>/dev/null | awk -v d="$(cd <dir> && pwd -P)" \\
    '/^c/ {c = substr($0, 2)} /^n/ {p = substr($0, 2); if (p == d || index(p, d "/") == 1) print c}' | sort -u
  \`\`\`

  Name any processes it finds, such as a dev server, an editor, or another agent.

## 2. Classify

**Merged.** Every worktree \`~/.t3/bin/t3 worktree gc --dry-run\` would remove. These go without
asking in step 3.

**Safe to remove.** Clean, no unique commits, and no merge found (pushed without a merged PR, or
never used).

**Needs a decision.** Show the reason for each:

- Every worktree gc skipped, with gc's reason. A locked worktree is shown but never offered,
  because \`~/.t3/bin/t3 worktree rm\` can't remove it. Unlocking it is the user's call.
- Dirty in any way. List the changed paths.
- Unique commits with no PR, or with a PR that's \`CLOSED\` without merging. List the commits.
- PR \`MERGED\` but the worktree has commits after \`headRefOid\`. List them.
- Every legacy or foreign worktree, with its path, branch or detached \`HEAD\`, and dirty state.

**Keep.** PR \`OPEN\`, or activity within the last 3 days. Show these so the user sees every
worktree, but don't offer them for removal unless asked. Keep wins over Safe to remove and Needs a
decision: a worktree that fits either of those and Keep goes in Keep, with its dirty paths, unique
commits, or gc skip reason in the reason column.

## 3. Remove the merged worktrees

Right after classifying, run \`cd <main> && ~/.t3/bin/t3 worktree gc\`, unless step 1 said not to.
It checks each worktree again before removing it, uses \`~/.t3/bin/t3 worktree rm --merged\` for a
squash merge, and deletes \`<branch>\` in \`main/\` after one when the PR contains it. Compare its
\`removed\` lines with the dry run. Move a worktree it kept back to Needs a decision with its new
reason, and report any worktree it removed that the dry run didn't list.

## 4. Ask

Print one compact table per bucket, Merged included, so the user sees what went. Columns: the
worktree's directory name, branch, PR link, last activity, the reason for its bucket, and an
in-use warning naming the processes found in step 1. Leave out empty buckets.

Then ask which worktrees to remove, as a multi-select question in this thread: one question for
Safe to remove and one for Needs a decision. Use your multi-select question tool when you have one
(\`AskUserQuestion\` with \`multiSelect: true\`, or your provider's equivalent). With more than 4
worktrees in a bucket, offer "All of them", "None", and "Let me list them" instead of one option
per worktree. Without such a tool, or after "Let me list them", print a numbered list per bucket
and ask the user to reply with the numbers to remove, \`all\`, or \`none\`.

For every picked worktree that step 1 found work in (dirty paths, unique commits, or post-merge
commits), say what removing it drops. If the answer leaves this unclear for one of them, ask once
more for that worktree before removing it.

## 5. Remove the picked worktrees

For each selected \`<prefix>/\` worktree, run from \`<main>\`:

\`\`\`bash
~/.t3/bin/t3 worktree rm <branch>            # no work found, or gc's reason starts "merged into"
~/.t3/bin/t3 worktree rm --merged <branch>   # gc's reason starts "PR #<n> merged"
~/.t3/bin/t3 worktree rm -f <branch>         # step 1 found work and the user chose to drop it
\`\`\`

\`--merged\` skips only the check for commits that exist nowhere else, so it still refuses a dirty
worktree. Pass \`-f\` only when step 1 found work in the worktree and the user picked it knowing
what it drops. Every other pick, including one gc skipped only for activity or a running process,
uses the plain or \`--merged\` form so \`~/.t3/bin/t3 worktree rm\` checks it again. If it refuses,
report its message and move on. Never retry with \`-f\`. If it says no worktree has the branch
checked out, report the worktree as already gone.

For a selected legacy or foreign worktree, run \`git -C <main> worktree remove <dir>\` (add
\`--force\` under the same rule as \`-f\`), then delete its branch with
\`git -C <main> branch -d <branch>\`. Use \`-D\` only when the user chose to drop the work.

## 6. Report

A few lines: what was removed, what was kept and why, and anything that failed with the tool's
message. If \`<main>/.claude/worktrees/\` or \`<container>/.claude/worktrees/\` is now empty, say it
can be deleted.
`;
