import {
  heavyJobsSection,
  noT3FilesNote,
  REFERENCES_DIR_NOTE,
  RESOLVE_BASE_BRANCH_BODY,
  RESOLVE_CONTAINER_AND_MAIN,
  t3LauncherNote,
} from "./shared.ts";

/** Takes one issue or described change from task to an open pull request. */
export const IMPLEMENT_PLAYBOOK = `# Implement playbook

Implement one change in an isolated git worktree and open a pull request. The message linking this file names the task (an issue or description). Nothing leaves the machine until independent reviews are triaged and confirmed findings are applied.

**Coordinated runs.** If the message contains \`Coordinated run for the <name> coordinator\`, read \`references/coordinated.md\` first and follow it alongside these steps. If it also says \`for one fix round only\`, skip steps 1-7 and run its Fix rounds section while still following its coordinated-run rules.

${REFERENCES_DIR_NOTE} ${t3LauncherNote()}

Authorized without asking: creating a worktree with \`~/.t3/bin/t3 worktree new\` when started in \`main/\` or the container, commits on that worktree's branch, creating/updating the local \`<branch>\` tracking ref in \`<main>\` (without editing its working tree), one push, one PR, the two project-board moves when configured, and (when \`<container>/t3.json\` defines \`screenshots\` and the PR touches rendered code) sending or launching (\`t3_thread_launch\`) the screenshot generator thread. Nothing else: no other branch, no merge, never force-push, amend, rebase, or reset, no edits to \`<main>\`'s working tree, and no issue edits beyond linking it and those two board moves. ${noT3FilesNote()}

${heavyJobsSection({ includeWorktreeCwd: true })}

## 1. Understand the task, then claim it

${RESOLVE_CONTAINER_AND_MAIN} If started in \`<container>\`, run \`cd main\` so git and forge commands run inside a checkout. Set \`<repo>\` to \`wt.name\` from legacy read-only \`<container>/.wt\` if present, else \`basename <container>\` (or the repository folder basename).

For an issue, read it with \`read_issue\` (comments included); if missing, run \`gh issue view <n> --comments -R <owner>/<repo>\` using \`<owner>/<repo>\` from \`git remote get-url origin\`. Call \`link_issue\`; if it fails, note it for the report and carry on.

Restate the work in one sentence: for a bug, what happens, what should happen, and likely cause location; else what changes and where.

Ask before creating the worktree or editing when the task is a wishlist of several problems, two readings give different diffs, multiple reasonable approaches exist, or the spec is out of reach (use your question tool if available, else end your turn with a message).

Name any parts a PR cannot do (dashboard setting, CMS edit, decision someone else owns) in the restatement and scope to the rest. If nothing can be done in a PR, log \`event: "stopped"\` per \`references/outcome-logging.md\`, say so, and stop.

**Project board.** Verify \`<container>\` is outside a Git work tree (\`git -C <container> rev-parse --is-inside-work-tree\` fails with "not a git repository"; treat \`true\` or any other error as not a container). Read optional \`projectBoard\` (\`<owner>/<number>\`) from \`<container>/t3.json\`, falling back to \`wt.project\` in legacy read-only \`<container>/.wt\` only when \`t3.json\` has no \`containerLayout\` key. With a GitHub remote, an issue, and a board, read \`references/project-board.md\` and claim the item before creating the worktree. Otherwise skip both board moves quietly without mentioning them.

## 2. Check or create the worktree

The base branch is the one the task names, else ${RESOLVE_BASE_BRANCH_BODY} Run \`git fetch origin <base>\` and compare against \`origin/<base>\`.

Run \`pwd && git status -sb\` and compare \`git rev-parse --path-format=absolute --git-dir\` with \`git rev-parse --path-format=absolute --git-common-dir\`:

- **Different paths:** already in a linked worktree; work here.
- **Same path** (in \`main/\` or container): pick \`<branch>\` matching \`git branch -r --sort=-committerdate | head -20\` (usually \`<type>/i<issue>-<slug>\` or \`<type>/<slug>\`) and run \`~/.t3/bin/t3 worktree new --base origin/<base> <branch>\`. It prints \`<worktree path>\`, sets \`<prefix>/<branch>\`, and makes \`<branch>\` in \`main/\` track it. Confirm with \`git -C <worktree path> status -sb\`. Because this thread (and any \`isolation: "shared"\` subagent) stays in \`main/\` or the container, pass \`cwd: "<worktree path>"\` on every \`t3_heavy_run\` call and run every shell/git command with \`cd <worktree path> && ...\` or \`git -C <worktree path>\` (do not assume \`cd\` persists). Exit 3 means not in container layout or \`containerLayout\` is off: relay its instructions and stop. Any other non-zero exit: relay its message and stop. If the \`t3\` CLI is unavailable, stop and ask before editing in \`main/\`.

Work only in the worktree; never edit \`<main>\`. Follow repo worktree setup rules; if none and dependencies are missing, install them with the package manager implied by the committed lockfile.

Verification command: the pre-push check in the repo's agent rules or contributing guide, else its usual lint, typecheck, and test scripts.

## 3. Implement through a subagent

Inspect the target code, then pick a routing role:

| Routing role | When |
| --- | --- |
| \`implementer-medium\` | Docs, copy, config, or a small change whose location is known |
| \`implementer-high\` | Bug needing tracing, or a feature, including multi-file (default when unsure) |
| \`implementer-xhigh\` | Cause still unknown after a first look, or touches auth, migrations, concurrency, public API, or money |

Launch one implementer with \`delegate_task\` (\`routingRole\`, \`role: "implementation"\`, \`isolation: "shared"\`, short \`title\`, no \`target\`). If \`delegate_task\` rejects \`routingRole\` (e.g. every candidate at or below the hard floor, default 15%, or no eligible provider), never retry without \`routingRole\` or drop to an unrouted target; stop and ask the user, quoting the message. If \`delegate_task\` is missing, implement it yourself by the same instructions, note it in the report, and add \`"self_fallback"\` to \`harness_fallbacks\`.

Fill in the \`task\` below (drop the heavy-queue bullet only when neither \`t3_heavy_run\` nor the \`t3\` CLI exists):

\`\`\`
You implement one change in an existing git worktree at \`<worktree path>\`. Run every shell/git command inside \`<worktree path>\` (\`cd <worktree path> && ...\` or \`git -C <worktree path>\`; do not assume \`cd\` persists), pass \`cwd: "<worktree path>"\` to every \`t3_heavy_run\` call, and edit nothing outside it.

Task: <restatement>
Issue: <URL and scope-setting comments, or "none">
Base branch: origin/<base>
Verification command: <command>

- Bug: find the actual defect, not the symptom, and fix the cause with the smallest diff. Other: build only what was asked.
- Follow repo conventions (AGENTS.md, CLAUDE.md, GEMINI.md, and neighboring idiom and comment density).
- Never start a dev server or Storybook. Never push, amend, rebase, or reset.
- Never commit \`.t3/\`, \`t3.json\`, or other T3 Code files.
- If T3 Code declines a command and says to continue without it, do not retry or work around it. If declined for skipping the heavy queue, rerun as the message says. Finish independent work, then stop and report the exact command, absolute directory, and why you need it.
- Run verification until it passes, then commit on the current branch. Follow repo commit convention; else a plain imperative subject saying what changed and where. No Co-Authored-By trailer.
- Run verification and any full test, check, lint, build, or install through the heavy queue (\`t3_heavy_run\` with \`cwd: "<worktree path>"\`; else \`cd <worktree path> && ~/.t3/bin/t3 run --queue heavy --\`, prefixing each heavy command around \`&&\` or \`;\`). Keep 1-2 targeted tests outside it. Run in background and wait; on timeout, retry through the queue, never without it.

Stop without committing and report why if no real defect matches, the code already does it or contradicts the issue, the diff grows into an unasked refactor, or verification fails for an unrelated reason.

Report back: commit SHA (or stop reason), what changed and why, verification result, and any adjacent problems left alone.
\`\`\`

End your turn; completion wakes this thread. Do not poll or loop.

Verify its work directly, not its summary: check \`git -C <worktree path> log origin/<base>..HEAD\` and run the verification command yourself (passing \`cwd: "<worktree path>"\` or inside \`<worktree path>\`). If it stopped, log \`pr_outcome\` \`event: "stopped"\` per \`references/outcome-logging.md\`, relay the reason, and stop. If wrong or incomplete, restart with what is missing, one tier higher if harder than judged. Record the actual implementer's \`providerInstanceId\`, \`model\` (\`implementer_model\`), \`effort\`, and model family (\`anthropic\`, \`gemini\`, or \`openai\`), or your own if implemented directly. Keep adjacent problems for the report.

## 4. Review before pushing

Read \`references/review.md\` and follow it completely before pushing.

## 5. Screenshots

Read \`<container>/t3.json\` only outside a Git work tree (never from inside a checkout). If it defines a \`screenshots\` block and the PR touches rendered code (web pages, components, native screens, styles, tokens) or already has \`### Screenshots\`, read \`references/screenshots.md\` after step 4 and follow it for drafting, sending (step 6), and follow-up. Otherwise skip screenshots completely without mentioning them in the PR body or report.

## 6. Push and open the PR

Run \`git remote get-url origin\` first and use that forge's CLI. On GitHub, pass \`-R <owner>/<repo>\` to every \`gh\` command.

**Branch rename and tracking.** Run with \`git -C <worktree path>\` (or \`cd\`). Check \`branch --show-current\`. Container layout applies when \`<container>/t3.json\` has \`"containerLayout": true\`, or legacy read-only \`<container>/.wt\` exists while \`t3.json\` has no \`containerLayout\` key. Read \`worktreeBranchPrefix\` from \`<container>/t3.json\`, stripping leading/trailing \`/\` (default \`wt\`). Local branch is \`<prefix>/<branch>\`; remote is \`<branch>\`.

Confirm \`--git-dir\` and \`--git-common-dir\` differ, and never run \`git branch -m\` when the current branch is \`<base>\` or the default branch. If the branch has a temporary T3 Code name (\`wt/1a2b3c4d\`, \`t3/1a2b3c4d\`, \`t3code/1a2b3c4d\`, or a UUID), or in a container layout lacks \`<prefix>/\`, pick \`<branch>\` matching \`git branch -r --sort=-committerdate | head -20\` (usually \`<type>/i<issue>-<slug>\` or \`<type>/<slug>\`, adding \`-2\` if taken) and run \`git -C <worktree path> branch -m <prefix>/<branch>\` (or \`<branch>\` outside a container layout).

In a container layout, ensure \`<branch>\` in \`<main>\` tracks \`<prefix>/<branch>\` before opening and after every later push:

- Missing (\`git -C <main> show-ref --verify --quiet refs/heads/<branch>\` fails): \`git -C <main> branch --track -- <branch> refs/heads/<prefix>/<branch>\`.
- Exists without tracking it: \`git -C <main> branch --set-upstream-to=refs/heads/<prefix>/<branch> -- <branch>\` only if \`<branch>\` is not the default branch, has no upstream or tracks \`origin/<branch>\`, and \`git -C <main> merge-base --is-ancestor refs/heads/<branch> refs/heads/<prefix>/<branch>\` passes.
- Never overwrite or reset a branch in \`<main>\` with commits not on \`<prefix>/<branch>\`; note failures or divergence in the report and carry on.

**Push and open.** Keep \`git push\` outside the heavy queue. Prefer \`pull_request_create\` (pass \`head: "<prefix>/<branch>"\` when you created a separate worktree in step 2); on GitHub then run \`gh pr edit <url> -R <owner>/<repo> --add-assignee @me\`. When unavailable, push from \`<worktree path>\` (confirming \`--git-dir\` != \`--git-common-dir\`) with \`cd <worktree path> && git push origin HEAD:<branch>\`, run \`gh pr create --head <branch> --base <base> --assignee @me -R <owner>/<repo> --title "..." --body "..."\` (or forge equivalent), and call \`link_pull_request\`.

Repo PR rules (agent rules, contributing guide, PR template) win. Otherwise:

- Terse bullets under \`###\` headings grouped by area: bold statement of what changed, then at most one clause of why (drop if obvious), outcome first.
- No prose paragraphs, narrative summary, restated diff, test plan, "CI is green" filler, or diff stats.
- End with \`Closes #N\` (or \`Refs #N\` if part of the issue remains undone; omit if no issue).
- Never mention reviews, subagents, or this playbook.
- If stacked, state it builds on top of that branch.
- Omit \`### Screenshots\` when sending a screenshot request; never mention a \`check-only\` pass.

**After opening.** If step 5 drafted a screenshot request, send it per \`references/screenshots.md\` (or \`references/coordinated.md\` in a coordinated run). If step 1 claimed a project-board item, move it to awaiting review per \`references/project-board.md\`.

## 7. Report

First line (never a bare \`#123\`, never omit, even with warnings):

    PR: [<full URL>](<full URL>)

Then (omit empty lines):

- What the change does (1-2 sentences), plus implementer routing role, provider, model, and effort.
- Findings applied, and findings rejected with reasons.
- Adjacent items left alone on purpose, and non-PR parts of the task.
- Failed project-board moves (do not report absent issue/board, or a post-PR move that succeeded).
- Failed or skipped tracking-branch updates in \`<main>\`.
- Screenshots: generator link and queued status (note \`check-only\`), or why unsent plus the request in a code block.

Leave the worktree on disk (\`~/.t3/bin/t3 worktree rm --merged\` removes it after merge). Log \`pr_outcome\` \`event: "opened"\` (or \`"stopped"\` without a PR) via \`record_pr_outcome\` when available (read \`references/outcome-logging.md\`).

If step 6 sent a screenshot request directly, follow section 3 of \`references/screenshots.md\`.

## Stops

- Diff grows past the task or turns into an unasked refactor: stop and ask before continuing.
- Push fails, forge CLI is not signed in, or verification fails for an unrelated reason: stop with actual output. Never open a PR on an unverified tree.
- Ending without a PR: log \`pr_outcome\` \`event: "stopped"\` via \`record_pr_outcome\` (best-effort, per \`references/outcome-logging.md\`) before stopping. If step 1 moved a project-board item to in-progress, include that and its original status in the stop message.
`;
