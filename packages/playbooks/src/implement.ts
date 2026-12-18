import {
  REVIEW_OUTCOME_LOGGING,
  REVIEW_RUN_BODY,
  REVIEW_SIZE_BODY,
  REVIEW_TRIAGE_CORE,
  REVIEW_UNDERSTAND_BODY,
} from "./reviewProcedure.ts";

/** Takes one issue or described change from task to an open pull request. */
export const IMPLEMENT_PLAYBOOK = `# Implement playbook

You implement one change in an isolated git worktree and open a pull request for it. The message
that linked this file names the task: an issue, or a description of the change. Nothing leaves
the machine until independent reviews are triaged and the confirmed findings are applied. If the
message says \`Coordinated run for the <name> coordinator\`, follow the "Coordinated runs" section
below alongside these steps.

Following this playbook authorizes creating a worktree with \`~/.t3/bin/t3 worktree new\` when started in
the main checkout or container folder, commits on that worktree's branch, creating or updating the
local \`<branch>\` tracking ref in \`<main>\` (without editing its working tree), one push of it,
one pull request, and the two status moves on the issue's project-board item described below. When
\`<container>/t3.json\` defines a \`screenshots\` block and the PR touches rendered code, it also
authorizes sending the repo's screenshot generator thread a request (normal or check-only) and
launching that thread with \`t3_thread_launch\` when none exists. Nothing else: no other branch,
no merge, never force-push, never amend, rebase, or reset, and no edits to the main checkout's
working tree. The issue gets no edit beyond linking it to this thread and those two board moves.

This file, \`t3.json\`, \`.t3/\`, and other T3 Code state stay out of every commit. Never copy this
playbook into the repo or add T3 Code config to it, and leave such files unstaged when
\`git status\` shows them.

## Heavy jobs

Queue heavy work so heavy jobs from every session on this machine run one at a time. Heavy work
is the verification command and any full test suite, typecheck, lint, build, or install. Keep
\`git push\`, targeted runs of one or two test files, and other light commands outside the heavy
queue so they don't sit behind long-running jobs. Never wrap a dev server, since it holds the
queue until it stops.

Use \`t3_heavy_run\` (always passing \`cwd: "<worktree path>"\` when working in a worktree
different from this thread's own checkout, including after \`~/.t3/bin/t3 worktree new\`). When the tool is
missing or refuses the call, run \`~/.t3/bin/t3 run --queue heavy -- <command>\` in your shell (agent
shells may not have \`t3\` on PATH). In a line with \`&&\` or \`;\`, put it in front of each heavy
command, as \`cd <dir> && ~/.t3/bin/t3 run --queue heavy -- <command>\`; before the whole line it queues
only the first part. The wait can outlast a command timeout, so run it in the background and wait
for it to finish. If it times out while waiting, run it again through the heavy queue, never
without it.

Run a heavy command directly only when neither \`t3_heavy_run\` nor the \`t3\` CLI exists
(\`~/.t3/bin/t3\` is missing and \`command -v t3\` finds nothing). A refused \`t3_heavy_run\` call
means \`~/.t3/bin/t3 run --queue heavy\`, never a direct run.

## 1. Understand the task, then claim it

If this session started in the container folder rather than a checkout (\`main/.git\` exists in the
current directory), \`cd main\` first so git and forge commands run inside a checkout. Then resolve
\`<main>\` as the parent of \`git rev-parse --path-format=absolute --git-common-dir\`. When
\`basename <main>\` is \`main\` and its parent is not inside a Git work tree, \`<container>\` is the
parent of \`<main>\`. Note \`<repo>\` as \`wt.name\` from a legacy read-only \`<container>/.wt\` file
when present, else \`basename <container>\` (or the repository folder basename without a
container).

For an issue, read it with T3 Code's \`read_issue\` tool, comments included, since the scope
often lives in the comments. When the tool is missing, fall back to
\`gh issue view <n> --comments -R <owner>/<repo>\`, with \`<owner>/<repo>\` from
\`git remote get-url origin\`. Link the issue to this thread with \`link_issue\`. If linking
fails, note it for the report and carry on.

Restate the work in one sentence. For a bug, say what happens, what should happen, and where
the cause likely lives. For anything else, say what changes and where.

Ask before creating the worktree or editing anything when the task is a wishlist of several
problems, two readings give different diffs, a feature has more than one reasonable approach, or
the spec is out of reach (a private design link, say). Ask with your provider's question tool if
it has one, otherwise in a message that ends your turn.

Some parts of a task can't be done in a PR: a dashboard setting, a CMS edit, a decision
someone else owns. Name them in the restatement and scope the run to the rest. If none of it
can be done in a PR, log \`event: "stopped"\` per "Outcome logging", say so, and stop.

**Claim the issue before creating the worktree.** Confirm \`<container>\` is outside a Git work
tree by checking that \`git -C <container> rev-parse --is-inside-work-tree\` fails with "not a git
repository" (treat \`true\` or any other error as not a container). Read optional \`projectBoard\`
(\`<owner>/<number>\`) from \`<container>/t3.json\`, falling back to \`wt.project\` in legacy
read-only \`<container>/.wt\` only when \`t3.json\` has no \`containerLayout\` key. With no issue, no
board, or a non-GitHub remote, skip this move and the post-PR move in step 6 quietly, without
mentioning them anywhere.

Otherwise, split \`projectBoard\` into \`<org>\` and \`<project>\` and move its item to in-progress
before creating the worktree. Find the item via
\`gh project item-list <project> --owner <org> --format json\` (pass a higher \`--limit\` if needed),
matching both \`content.repository\` and the issue number. Read the project ID via
\`gh project view <project> --owner <org> --format json -q .id\` and status field and option IDs
via \`gh project field-list <project> --owner <org> --format json\` when unknown, then run:

\`\`\`bash
gh project item-edit --id <item> --project-id <proj> \\
  --field-id <status-field> --single-select-option-id <in-progress>
\`\`\`

Keep the item, project, field IDs, and the item's original status for step 6 and stop reports. If
the issue is not on the board, no in-progress status exists, or the edit fails, note it for the
report and carry on.

## 2. Check or create the worktree

The base branch is the one the task names, else the integration branch the repo's agent rules
files (\`AGENTS.md\`, \`CLAUDE.md\`, \`GEMINI.md\`) name, else the repo's default branch.
\`git symbolic-ref --short refs/remotes/origin/HEAD\` prints it as \`origin/<branch>\`, so strip
the \`origin/\` prefix. When \`origin/HEAD\` is unset, ask the forge instead, on GitHub with
\`gh repo view -R <owner>/<repo> --json defaultBranchRef -q .defaultBranchRef.name\`. Run
\`git fetch origin <base>\` and compare against \`origin/<base>\` from here on.

Run \`pwd && git status -sb\` and compare \`git rev-parse --path-format=absolute --git-dir\` with
\`git rev-parse --path-format=absolute --git-common-dir\`:

- If they print different paths, this thread is already in a linked worktree. Work here.
- If they print the same path (you started in \`main/\` or the container folder), pick a branch
  name \`<branch>\` matching the repo's convention
  (\`git branch -r --sort=-committerdate | head -20\`), usually \`<type>/i<issue>-<slug>\` or
  \`<type>/<slug>\`. Create the worktree with:

  \`\`\`bash
  ~/.t3/bin/t3 worktree new --base origin/<base> <branch>
  \`\`\`

  If \`~/.t3/bin/t3\` is absent and \`command -v t3\` finds \`t3\`, run
  \`t3 worktree new --base origin/<base> <branch>\`. It prints \`<worktree path>\` on stdout, puts
  the worktree on \`<prefix>/<branch>\`, and makes \`<branch>\` in \`main/\` track it. Confirm with
  \`git -C <worktree path> status -sb\`. Because this thread's own checkout (and any
  \`isolation: "shared"\` subagent's checkout) stays in \`main/\` or the container, pass
  \`cwd: "<worktree path>"\` on every \`t3_heavy_run\` call and run every shell or git command with
  \`cd <worktree path> && ...\` or \`git -C <worktree path>\` (do not assume \`cd\` persists across
  shell commands). If \`worktree new\` exits 3 (either form), the repo is not in the container layout (\`main/\`
  + \`worktrees/\`) or \`containerLayout\` is off; relay its instructions and stop. On any other
  non-zero exit (such as worktree workflow tools off or a branch conflict), relay its message and
  stop. If the \`t3\` CLI is unavailable, stop and ask before editing in the main checkout.

All work happens in the worktree. Never edit the main checkout. Follow the repo's rules for
setting up a worktree; when they say nothing and dependencies are missing, install them with the
package manager the committed lockfile implies.

The verification command is the check the repo's agent rules files or contributing guide say
to run before pushing, else its usual lint, type-check, and test scripts.

## 3. Implement through a subagent

Look at the code the restatement points to, enough to judge how hard the change is, then pick
a routing role:

| Routing role         | When                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| \`implementer-medium\` | Docs, copy, config, or a small change whose location is already known                                                      |
| \`implementer-high\`   | A bug whose cause needs tracing, or a feature, including one that edits several files or areas. The default when unsure    |
| \`implementer-xhigh\`  | The cause is still unknown after a first look, or the change touches auth, migrations, concurrency, a public API, or money |

Start one implementer with \`delegate_task\`: \`routingRole\` set to that role,
\`role: "implementation"\`, \`isolation: "shared"\` so it works in this worktree, and a short
\`title\`. Don't pass \`target\`. T3 Code picks the provider, model, and effort for the role, and
a \`target\` would override it. If \`delegate_task\` rejects the routing role (for example because
every candidate is at or below the configured hard floor, default 15%, or no eligible provider can
run it), never retry without \`routingRole\` or drop to an unrouted target. Stop and ask the user,
quoting the router's message. If \`delegate_task\` is missing, implement the change yourself by the
same instructions, note it in the report, and add \`"self_fallback"\` to \`harness_fallbacks\`.

The \`task\` is these instructions with the placeholders filled in. Drop the heavy-queue bullet
only when neither \`t3_heavy_run\` nor the \`t3\` CLI exists.

\`\`\`
You implement one change in an existing git worktree at \`<worktree path>\`. Run every shell or
git command inside \`<worktree path>\` (use \`cd <worktree path> && ...\` or \`git -C <worktree path>\`;
do not assume \`cd\` persists across commands), pass \`cwd: "<worktree path>"\` to every
\`t3_heavy_run\` call, and edit nothing outside it.

Task: <the restatement>
Issue: <its URL and the comments that set scope, or "none">
Base branch: origin/<base>
Verification command: <the command>

- For a bug, find the actual defect rather than pattern-matching the symptom, and fix the
  cause with the smallest diff that does it.
- For anything else, build what the task asks for and nothing more.
- Follow the repo's conventions: its agent rules files (AGENTS.md, CLAUDE.md, GEMINI.md) and
  the neighboring code's idiom and comment density.
- Never start a dev server or Storybook. Never push, amend, rebase, or reset.
- Never commit \`.t3/\`, \`t3.json\`, or other T3 Code files.
- If T3 Code declines a command and tells you to continue without it, don't retry it or work
  around it. When it declines a full run for skipping the heavy queue, rerun it as the message
  says. Finish what doesn't depend on it, then stop and report the exact command, the
  absolute directory, and why you need it.
- Run the verification command until it passes, then commit on the current branch. Follow the
  repo's commit message convention; with none, use a plain imperative subject saying what
  changed and where. No Co-Authored-By trailer.
- Run verification and any other full test, check, lint, build, or install through the heavy queue
  (\`t3_heavy_run\` with \`cwd: "<worktree path>"\`; when it is missing or refused,
  \`cd <worktree path> && ~/.t3/bin/t3 run --queue heavy --\`;
  in a line with \`&&\` or \`;\`, put it in front of each heavy command). Keep targeted runs of one or two tests outside it. Run
  in the background and wait; if a wait times out, retry through the queue, never without it.

Stop without committing and report why when no real defect matches the report, when the code
already does what was asked or contradicts what the issue assumes, when the diff grows into a
refactor the task didn't ask for, or when verification fails for a reason unrelated to the
change.

Report back with the commit SHA (or the stop reason), what changed and why, the verification
command's result, and any adjacent problems you noticed but left alone.
\`\`\`

Completion wakes this thread. Don't poll the task or wait on it in a loop. End your turn and
continue when it reports.

Then check its work, not its summary. \`git -C <worktree path> log origin/<base>..HEAD\` shows its
commits, and you run the verification command yourself (passing \`cwd: "<worktree path>"\` to
\`t3_heavy_run\`, or running inside \`<worktree path>\`). If it stopped instead (no real defect, the code already
does it, the scope grew), log \`pr_outcome\` with \`event: "stopped"\` per "Outcome logging", relay
the reason, and end the run. If its result is wrong or incomplete, start it again with what's
missing, one tier higher if the miss looks like the work was harder than you judged. Keep the
adjacent problems it noted for the report, and record the actual implementer's
\`providerInstanceId\`, \`model\` (for \`implementer_model\`), \`effort\`, and model family (such as
\`anthropic\`, \`gemini\`, or \`openai\`) from the \`delegate_task\` result (or your own if you
implemented it directly) for step 4 and "Outcome logging".

## 4. Review before pushing

Run the same review procedure as \`/herd-review\` below on this worktree, with:

- \`<path>\` set to the worktree path and the exact diff command \`git diff origin/<base>...HEAD\`;
- the restatement, the issue URL if there is one, and the implementer's model family as
  \`implementerFamily\` on every \`mixedReview\` slot (omitted when it isn't \`anthropic\`,
  \`gemini\`, or \`openai\`);
- auto-apply enabled: because this is an \`/implement\` run, **apply all confirmed blocking and
  worth-fixing findings without asking**, skipping any interactive triage prompt or Open Artifact
  workbook (in a coordinated run, still ask the coordinator about any finding on the "Ask instead
  of deciding" list).
- treat a count from the message as pinned only when it is an explicit reviewer-count instruction
  in the message that linked this file (such as \`reviewers: 4\`), never an issue number like \`#4\`.

Verify the diff is non-empty before spawning reviewers.

### Understand the change first

${REVIEW_UNDERSTAND_BODY}

### Size the review

${REVIEW_SIZE_BODY}

### Independent reviews

${REVIEW_RUN_BODY}

### Triage and apply

${REVIEW_TRIAGE_CORE}

Apply every confirmed blocking and worth-fixing finding without asking, leaving nits alone. Send
wrong-cause findings back to an implementer (step 3). Rerun verification via the heavy queue
(\`cwd: "<worktree path>"\` on \`t3_heavy_run\`, or inside \`<worktree path>\`), then add one new
commit (never amend, rebase, or reset). Keep \`review_blocking_applied\`,
\`review_worth_fixing_applied\`, applied findings, and rejected findings with reasons. Log the
review round once with \`record_pr_outcome\` (see "Outcome logging").

## 5. Screenshots

Run this after review findings are committed, so after-shots show the final state. Read
\`<container>/t3.json\` only outside a Git work tree (never from a committed file inside a
checkout). With no container or no \`screenshots\` block in \`<container>/t3.json\`, skip this
section, the screenshot request in step 6, and step 8.

Classify the whole PR against its base by whether a visible change is expected (rendered code is
anything drawing web pages, components, or native screens, including styles and tokens). If the
PR body already has a \`### Screenshots\` section, the request is always normal so the generator can
redo or remove the table:

- **No rendered code changed** (backend, CLI, docs, config): skip this section, step 6's request,
  and step 8; do not mention screenshots in the PR body or report.
- **Rendered code changed, nothing should look different** (refactor, rename, token move, UI
  dependency bump): draft a **check-only** request (\`/screenshots <PR URL> check-only\`). The
  generator diffs affected screens and adds nothing to the PR. Never mention it in the PR body.
- **Visible change expected**: draft a **normal** request (\`/screenshots <PR URL>\`).

Never capture here, and never switch, pull, or start anything in \`main/\`. Finish and verify all
current changes first, then draft one request for the whole batch.

Enumerate screens from the diff: one row per distinct visual change (one representative screen
for repeated changes, naming the others), touched states or variants only when they differ,
confirmation-only screens marked "check only", no test evidence as rows, and interaction steps
for modals or form errors. Include:

- how to reach each screen (route, scenario or story, breakpoints, exact steps, and app inputs
  such as theme, feature flag, or signed-in role);
- each screen marked "changes" (describing only this PR's change and coordinates where known) or
  "check only";
- known noise and how to handle it (live timers, auto-advancing steps, enter animations);
- close-ups worth having (such as a small element on a large frame).

Leave SHAs out, or give them only as a cross-check. Send the drafted request in step 6.

## 6. Push and open the PR

Run \`git remote get-url origin\` first, since origin isn't always GitHub, and use that forge's
CLI. On GitHub, pass \`-R <owner>/<repo>\` from that URL to every \`gh\` command, since in a fork
\`gh\` can resolve to the upstream repository.

**Branch rename and tracking.** Run commands below with \`git -C <worktree path>\` (or
\`cd <worktree path> &&\`). Check \`git -C <worktree path> branch --show-current\`. The repo uses
the container layout when \`<container>/t3.json\` has \`"containerLayout": true\`, or legacy
read-only \`<container>/.wt\` exists while \`t3.json\` has no \`containerLayout\` key. Read
\`worktreeBranchPrefix\` from \`<container>/t3.json\`, stripping leading/trailing \`/\` (default \`wt\`,
prefix \`<prefix>/\`). Local branch stays \`<prefix>/<branch>\`; remote branch is \`<branch>\`.

Confirm \`--git-dir\` and \`--git-common-dir\` differ first, and never run \`git branch -m\` when the
current branch is \`<base>\` or the default branch. If the branch has a temporary T3 Code name
(\`wt/1a2b3c4d\`, \`t3/1a2b3c4d\`, \`t3code/1a2b3c4d\`, or a UUID), or in a container layout lacks
\`<prefix>/\`, pick \`<branch>\` matching \`git branch -r --sort=-committerdate | head -20\` (usually
\`<type>/i<issue>-<slug>\` or \`<type>/<slug>\`, adding \`-2\` if taken) and run
\`git -C <worktree path> branch -m <prefix>/<branch>\` (or \`<branch>\` outside a container layout).

In a container layout, ensure \`<branch>\` in \`<main>\` tracks \`<prefix>/<branch>\` before opening
the PR and after every later push:

- Missing (\`git -C <main> show-ref --verify --quiet refs/heads/<branch>\` fails): run
  \`git -C <main> branch --track -- <branch> refs/heads/<prefix>/<branch>\`.
- Exists without tracking \`refs/heads/<prefix>/<branch>\`: run
  \`git -C <main> branch --set-upstream-to=refs/heads/<prefix>/<branch> -- <branch>\` only when
  \`<branch>\` is not the default branch, has no upstream or tracks \`origin/<branch>\`, and
  \`git -C <main> merge-base --is-ancestor refs/heads/<branch> refs/heads/<prefix>/<branch>\` passes.
- Never overwrite or reset a branch in \`<main>\` with commits not on \`<prefix>/<branch>\`; note
  failures or divergence in the report and carry on.

**Push and open.** Keep \`git push\` outside the heavy queue. Prefer \`pull_request_create\` (it runs
push approval, opens against \`<base>\`, and links the PR); pass \`head: "<prefix>/<branch>"\` when
you created a separate worktree in step 2. On GitHub, then run
\`gh pr edit <url> -R <owner>/<repo> --add-assignee @me\`.

When \`pull_request_create\` is unavailable, push from \`<worktree path>\` (confirming \`--git-dir\`
and \`--git-common-dir\` differ) with \`<branch>\` omitting \`<prefix>/\`:

\`\`\`bash
cd <worktree path> && git push origin HEAD:<branch>
\`\`\`

Then open with \`gh pr create --head <branch> --base <base> --assignee @me -R <owner>/<repo> --title "..." --body "..."\`
(or forge equivalent) and call \`link_pull_request\`.

The repo's own PR rules (its agent rules files, contributing guide, and PR template) win.
Where they say nothing:

- Write the body as terse bullets under \`###\` headings grouped by area. Each bullet is a bold
  statement of what changed, then at most one clause of why, dropped when it's obvious. Put
  the outcome first, not the mechanism.
- No prose paragraphs, narrative summary, or restated diff. No test plan section, no "CI is
  green" filler, no diff stats.
- End with \`Closes #N\` for an issue. If the PR leaves any part of the issue undone, use
  \`Refs #N\` instead so merging doesn't close it. With no issue, leave the line out.
- Never mention the reviews, the subagents, or this playbook. The body describes the branch as
  it is.
- When the branch stacks on another branch, say it builds on top of that branch.
- Leave out a \`### Screenshots\` section when sending a screenshot request; the generator adds it
  before \`Closes\` or \`Refs\` when visible changes exist. Never mention a check-only pass.

**Send the screenshot request.** If step 5 drafted a request (skip in coordinated runs), send it
once the PR exists. If "Companion playbooks" says the Screenshots playbook is turned off in
Settings, do not launch or message a generator thread; put the request in a code block in the
report and ask the user to enable it under Settings -> Labs -> Worktree workflow. Otherwise,
target the thread titled \`Screenshot generator: <repo>\`:

- Search with \`t3_thread_search\` for \`Screenshot generator: <repo>\`, skipping archived threads
  and matching only that exact title. Send the request (\`/screenshots <PR URL>\` or
  \`/screenshots <PR URL> check-only\` plus details) via \`t3_thread_send\` (\`mode: "queue"\`), keeping
  its link and \`runId\` for step 8.
- If none exists, search once more, then call \`t3_thread_launch\` with
  \`title: "Screenshot generator: <repo>"\`, omitting \`projectId\` and \`workspaceStrategy\`, and the
  request as \`message\`. Pick \`modelSelection\` from \`orchestrator_capabilities\`
  (\`routingRole: "shots"\`), omitting it on first-time setup when neither
  \`<container>/worktrees/shots-runner\` nor \`<container>/.t3-shots/\` exists.
- Without \`t3_thread_search\`, message a matching peer agent or include the request in the report.

A failed send does not fail the run; note it in the report.

**Move the project board item.** With an issue, \`projectBoard\`, and GitHub remote, move the item
to the awaiting-review status (\`Ready for review\`, \`In review\`, ...) via \`gh project item-edit\`
using the saved IDs. Report missing status or errors and carry on.

## 7. Report

The report's first line is the PR link, with the full URL as both text and target:

    PR: [<full URL>](<full URL>)

Never a bare \`#123\`, and never leave the link out, even when the run ends with a warning.
Then:

- What the change does, in a sentence or two, and the implementer's routing role, provider,
  model, and effort.
- Findings applied, and findings rejected with the reason.
- Anything adjacent left alone on purpose, and any part of the task a PR can't do.
- Any project-board move that claiming the issue or opening the PR could not make, and why. Do
  not report an absent issue or board, or a board move that succeeded once the PR opened.
- Any tracking-branch update in \`<main>\` that failed or was skipped because the branch diverged.
- Screenshots: the generator thread's link and that the request is queued (noting when it is
  check-only), or why no request went out plus the request in a code block to paste.

Leave out every line with nothing to say. Leave the worktree on disk; \`~/.t3/bin/t3 worktree rm --merged\`
removes it after the PR merges.

Log a \`pr_outcome\` event with \`event: "opened"\` (or \`event: "stopped"\` when ending without a PR)
through \`record_pr_outcome\` when the tool is available, following "Outcome logging" below.

## 8. Screenshot follow-up

Run only when step 6 sent a screenshot request directly (skip in coordinated runs). The generator
won't send a separate message back; its reply is the last message of the turn your request
started. Wait via \`t3_thread_wait\` on the returned run, then read that last message with
\`t3_thread_read\`. On timeout with \`next\`, follow it and end the turn; never poll.

Check the reply against the diff. If a screen missed an expected change or had an unexplained diff
(including on check-only), resend a corrected request if the request was wrong, or tell the user
without fixing code unasked if the code is wrong. If a normal request yields no rows, re-check the
diff and resend (or \`check-only\` if nothing changed). Post a brief follow-up noting table status,
unverified rows, layout defects, or uncaptured rows (one line for a clean check-only pass). After
later commits touching rendered code, send one new request for the whole verified batch.

## Outcome logging

Calls to \`record_pr_outcome\` are best-effort. If the tool is absent, disabled, or returns an
error, carry on without stalling. Set \`repo\` to \`wt.name\` from a legacy \`<container>/.wt\` file
when present, otherwise the container or repository folder basename (for example \`"t3code"\`).
Omit unknown fields instead of inventing values.

### \`review\`

Log once per completed review round, after step 4 triage finishes.

${REVIEW_OUTCOME_LOGGING}

### \`pr_outcome\`

Log in step 7, on any stop without a PR, and once after each completed fix round. Pass
\`type: "pr_outcome"\` with \`event\` set to \`"opened"\`, \`"stopped"\`, or \`"fix_round"\`, plus \`repo\`,
\`pr_key\` (in coordinated runs; omit otherwise), \`pr_thread_id\` (optional), \`pr_url\` (full PR URL
for \`"opened"\` and \`"fix_round"\`; omit on \`"stopped"\`), \`provider\` (the implementer's
\`providerInstanceId\` when delegated to another provider, else this thread's
\`providerInstanceId\`), \`model\` (this thread's model), \`implementer_model\` (the actual model that
implemented the change, such as the mid model on \`implementer-medium\`, the escalated top model on
retry, or this thread's model if implemented directly), \`effort\` (implementer effort tier, such as
\`medium\`, \`high\`, or \`xhigh\`), \`fix_rounds\` (\`0\` on \`"opened"\` and \`"stopped"\`, then \`1\`, \`2\`, and
so on for each completed \`"fix_round"\`), \`review_blocking_applied\`,
\`review_worth_fixing_applied\`, and \`harness_fallbacks\` (\`[]\` when none; add \`"self_fallback"\` when
\`delegate_task\` was missing and you implemented directly; record reviewer fallbacks such as
\`"single_family"\` on \`review.reviewers[].fallback\` instead of duplicating them here). Never log
\`"merged"\`, \`"dropped"\`, or \`"rate_limited"\`; the coordinator records those.

## Coordinated runs

A message containing \`Coordinated run for the <name> coordinator\` comes from a coordinator
thread. The coordinator speaks for the user: wherever this playbook says to ask or tell the
user, ask or tell the coordinator. Talk only to the coordinator, never to another PR or helper
thread. The brief settles the restatement, scope, starting point, PR base, and container
folder, so do not ask about those again. Wherever this playbook refers to the base, including
the implementer brief and the review diff command, use the brief's PR base.

**Messages.** Never use an interactive user-question tool (\`AskUserQuestion\`, \`ask_question\`,
or equivalent) in a coordinated run. Send every message to the coordinator thread ID from the
brief using \`t3_thread_send\` with \`mode: "queue"\`. Start each message with your key (for
example \`P3\`) and its kind:

- \`P3 question:\` for anything you need decided. End your turn after sending it.
- \`P3 screenshots: <request path>\` to ask the coordinator to run a screenshot request. End
  your turn after sending it.
- \`P3 need: <exact command> in <absolute dir>, because <reason>\` for a declined command, as
  described below. Keep working on what does not depend on it.
- \`P3 report:\` with the report at the end of the first run and each fix round, or when the
  coordinator sends \`Send your report.\` Make it the final message of your turn as well.

Send nothing else. Each message wakes the coordinator for a full turn, so do not announce that
a PR opened, a push landed, or a step finished; put progress in the report instead.

Coordinator replies arrive as new messages starting with \`Answer:\`, \`Done:\`,
\`Screenshots reply:\`, \`Feedback, no screenshot run:\`, or \`Fix round <n>\`. A message starting
with \`Coordinator moved: <thread ID>\` means a new coordinator took over: send every later
message to that thread ID and continue. If you were waiting for \`Answer:\`, \`Done:\`, or
\`Screenshots reply:\`, keep waiting and resend nothing already sent. If \`t3_thread_send\`
fails, put the message in your final message of the turn so the coordinator's liveness check
reads it. If a user-question tool returns a note that the real answer will follow as a
message, end your turn and wait for it.

A brief saying \`for one fix round only\` skips steps 1 to 8 above. Confirm the branch with
\`git status -sb\`, run the fix-round steps below on the fix-round message in the brief, and end
with a \`report:\` message.

**Declined actions.** On Antigravity CLI, check \`permissions.allow\` in
\`~/.gemini/antigravity-cli/settings.json\` early and prefer allowed commands; if the file is
missing or reading it is declined, continue without it. When T3 Code declines an action and
tells you to continue without it, never retry it or work around it with a rephrased command,
wrapper script, or substitute tool. The exception is a full test, build, typecheck, or lint run
declined for running outside the heavy queue: rerun it exactly as the message says, which
names the \`t3\` launcher by its full path. Send a \`need:\` message with the exact command, absolute
directory, and reason, then continue with independent work. End your turn when nothing else
can move. The reply starts with \`Done:\` (exit status and output) or \`Answer:\` (why it was
not run or what to do instead). Never send your report while a \`need:\` is unanswered. Forward
any declined command reported by your implementer or a reviewer the same way.

**Ask instead of deciding.** Unless the brief settles it, send a \`question:\` message and wait
for \`Answer:\` before:

- growing or narrowing scope, including unrelated fixes noticed along the way;
- taking an approach other than the brief's, or a second reading of the issue;
- using another branch or base, stacking, or reusing a branch;
- resolving a conflict by choosing one side's behavior over the other's, or editing code outside
  the PR's scope;
- deciding user-visible behavior, copy, or design the issue does not specify;
- touching schemas, contracts, migrations, persistence formats, auth, public APIs,
  dependencies, CI, build or release config, or telemetry;
- taking any forge action beyond this playbook's authorization.

Ask even when the change looks small. Apply confirmed review findings per step 4, except any
finding on this list: ask about that one instead.

**Worktree setup.** T3 Code already made this worktree from the brief's starting point and
named its branch. Do not run \`worktree new\` in any form. If \`HEAD\` is not at the starting point, move
it there once before your first commit, only while the working tree is clean and this worktree
has no commits of its own (\`git reflog show --format=%gs HEAD | grep -q '^commit'\` finds
none): run \`git fetch origin\` and \`git reset --hard <start-from>\`. If git reports a locked
ref, T3 Code is still renaming the branch, so retry. Install dependencies if missing or if the
lockfile differs from what is installed.

**Screenshots.** The coordinator runs the generator; never contact it directly, and skip its
link and step 8. Once the PR is open and step 5 applies, write \`.shots-request/request.md\` inside
this worktree (with \`.shots-request/.gitignore\` holding \`*\`) and send
\`P<n> screenshots: <absolute path>\`. \`Screenshots reply:\` gives the reply path or why none exists.
Resend corrected requests when the generator asks or the request was wrong; report code defects.
A \`Feedback, no screenshot run:\` message authorizes commits, one push, and one body edit like a
fix round; apply it, verify via heavy queue, push, check tracking, update the body, rewrite the
request, and resend.

**Opening the PR.** Follow step 6's branch rename and tracking-branch rules, using the worktree
branch prefix from the brief when given (otherwise \`worktreeBranchPrefix\` in
\`<container>/t3.json\`, default \`wt\`), and push outside the heavy queue with
\`git push origin HEAD:<branch>\` so the remote branch omits the \`<prefix>/\` prefix. Check the
local tracking branch in \`<container>/main\` before opening the PR and after every later push.

Open the PR against the brief's PR base as a draft. In a container layout, open it with
\`gh pr create --draft --head <branch> --base <base> --assignee @me -R <owner>/<repo>\` (or the
forge's equivalent) and then call \`link_pull_request\`; otherwise use \`pull_request_create\` with
\`draft: true\` (or \`gh pr create --draft --assignee @me\`) and, on GitHub after
\`pull_request_create\`, assign it with \`gh pr edit <url> -R <owner>/<repo> --add-assignee @me\`. If
the forge rejects drafts, open it without \`--draft\` and say so in your report. Never call
\`watch_pull_request\` and never mark the PR ready, in the first run or a fix round; the coordinator
does both.

**Report last line.** Send \`P<n> report:\` after any screenshot exchange ends. Its last line,
and the last line of your final message, must be
\`PR <full URL>, head <SHA>, branch <prefix>/<branch>, checks and reviews <state>\`, or
\`Stopped: <reason>\` when there is no PR.

**Fix rounds.** A coordinator message starting with \`Fix round\` starts a fix round for your
PR (a failing check, a conflict, or a failing screenshot row). Beyond the authorization at the
top of this file, each round authorizes its own commits, one push, and one description edit.
Do only what the message lists. Add new commits and never amend, rebase, or reset. For a
conflict, run \`git fetch origin\` and merge \`origin/<base>\` into the branch. Run verification
through the heavy queue, push outside the heavy queue with \`git push origin HEAD:<branch>\`,
and check the local tracking branch in \`<container>/main\` as above. When what the PR does
changed, read the current body with \`gh pr view <n> -R <owner>/<repo> --json body -q .body\`,
edit only the affected bullets while keeping any \`### Screenshots\` section and
\`Closes\`/\`Refs\` line intact, and write it back with \`gh pr edit <n> -R <owner>/<repo> --body\`.
If the fix touches rendered code, send one new \`screenshots:\` message for the whole round
after the description edit. Log a \`fix_round\` event with \`record_pr_outcome\` (including the
updated \`fix_rounds\` count, \`pr_url\`, \`provider\`, \`model\`, \`implementer_model\`, and \`effort\`),
then send \`P<n> report:\` ending with the same last line.

## Stops

- If the diff grows past what the task needs, or turns into a refactor it didn't ask for, say
  so and get a go-ahead before going on.
- If the push fails, the forge CLI isn't signed in, or verification fails for a reason
  unrelated to the change, stop with the actual output. Never open a PR on a tree you couldn't
  verify.
- Whenever a run ends without opening a PR, log \`pr_outcome\` with \`event: "stopped"\` via
  \`record_pr_outcome\` (best-effort) before stopping. If step 1 already moved the issue's
  project-board item to in-progress, state that in the stop message (including its original
  status) so the user can move it back.
`;
