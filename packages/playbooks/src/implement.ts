/** Takes one issue or described change from task to an open pull request. */
export const IMPLEMENT_PLAYBOOK = `# Implement playbook

You implement one change in this thread's worktree and open a pull request for it. The
message that linked this file names the task: an issue, or a description of the change.
Nothing leaves the machine until independent reviews are triaged and the confirmed findings
are applied. If the message says \`Coordinated run for the <name> coordinator\`, follow the
"Coordinated runs" section below alongside these steps.

Following this playbook authorizes commits on this thread's branch, one push of it, and one
pull request. Nothing else: no other branch, no merge, never force-push, and never amend,
rebase, or reset. The issue gets no edit beyond linking it to this thread.

This file, \`.t3/\`, and other T3 Code state stay out of every commit. Never copy this playbook
into the repo or add T3 Code config to it, and leave such files unstaged when \`git status\`
shows them.

## Heavy jobs

Queue heavy work so heavy jobs from every session on this machine run one at a time. Heavy work
is the verification command and any full test suite, typecheck, lint, build, or install. Keep
\`git push\`, targeted runs of one or two test files, and other light commands outside the heavy
queue so they don't sit behind long-running jobs. Never wrap a dev server, since it holds the
queue until it stops.

Use \`t3_heavy_run\` when the MCP tool is available; otherwise run
\`t3 run --queue heavy -- <command>\` when \`command -v t3\` finds \`t3\`. Wrap a shell command
that has \`&&\` or \`;\` whole, as \`t3 run --queue heavy -- sh -c '<command>'\`, or only its
first part waits. The wait can outlast a command timeout, so run it in the background and wait
for it to finish. If it times out while waiting, run it again through the heavy queue, never
without it.

When neither \`t3_heavy_run\` nor \`t3\` is available, run the same commands directly.

## 1. Understand the task

For an issue, read it with T3 Code's \`read_issue\` tool, comments included, since the scope
often lives in the comments. When the tool is missing, fall back to
\`gh issue view <n> --comments -R <owner>/<repo>\`, with \`<owner>/<repo>\` from
\`git remote get-url origin\`. Link the issue to this thread with \`link_issue\`. If linking
fails, note it for the report and carry on.

Restate the work in one sentence. For a bug, say what happens, what should happen, and where
the cause likely lives. For anything else, say what changes and where.

Ask before editing anything when the task is a wishlist of several problems, two readings give
different diffs, a feature has more than one reasonable approach, or the spec is out of reach
(a private design link, say). Ask with your provider's question tool if it has one, otherwise
in a message that ends your turn.

Some parts of a task can't be done in a PR: a dashboard setting, a CMS edit, a decision
someone else owns. Name them in the restatement and scope the run to the rest. If none of it
can be done in a PR, stop and say so.

## 2. Check the worktree

Run \`pwd && git status -sb\`. This thread should already run in a T3 Code worktree made from
the project's default base. If \`git rev-parse --git-dir\` and \`git rev-parse --git-common-dir\`
print the same path, this is the project's main checkout, not a worktree. Stop and ask before
editing.

The base branch is the one the task names, else the integration branch the repo's agent rules
files (\`AGENTS.md\`, \`CLAUDE.md\`, \`GEMINI.md\`) name, else the repo's default branch.
\`git symbolic-ref --short refs/remotes/origin/HEAD\` prints it as \`origin/<branch>\`, so strip
the \`origin/\` prefix. When \`origin/HEAD\` is unset, ask the forge instead, on GitHub with
\`gh repo view -R <owner>/<repo> --json defaultBranchRef -q .defaultBranchRef.name\`. Run
\`git fetch origin <base>\` and compare against \`origin/<base>\` from here on.

Follow the repo's rules for setting up a worktree. When they say nothing and dependencies are
missing, install them with the package manager the committed lockfile implies.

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
a \`target\` would override it. If \`delegate_task\` rejects the routing role, call it once more
without \`routingRole\` and say so in the report. If \`delegate_task\` is missing, implement the
change yourself by the same instructions and say so in the report.

The \`task\` is these instructions with the placeholders filled in. Drop the heavy-queue bullet
when neither \`t3_heavy_run\` nor \`t3\` is available.

\`\`\`
You implement one change in an existing git worktree. \`cd <worktree path>\` first and confirm
with \`pwd && git status -sb\`. Edit nothing outside it.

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
- Never commit \`.t3/\` or other T3 Code files.
- If T3 Code declines a command and tells you to continue without it, don't retry it or work
  around it. Finish what doesn't depend on it, then stop and report the exact command, the
  absolute directory, and why you need it.
- Run the verification command until it passes, then commit on the current branch. Follow the
  repo's commit message convention; with none, use a plain imperative subject saying what
  changed and where. No Co-Authored-By trailer.
- Run the verification command, and any other full test, check, lint, build, or install, through
  the shared heavy queue (\`t3_heavy_run\` when available, else \`t3 run --queue heavy --\`), so
  heavy jobs run one at a time. Wrap a shell command with \`&&\` or \`;\` whole, as
  \`t3 run --queue heavy -- sh -c '<command>'\`. Keep targeted runs of one or two test files and
  other light commands outside the heavy queue. The wait can outlast a command timeout, so run
  it in the background and wait for it. If it times out while waiting, run it again through the
  heavy queue, never without it.

Stop without committing and report why when no real defect matches the report, when the code
already does what was asked or contradicts what the issue assumes, when the diff grows into a
refactor the task didn't ask for, or when verification fails for a reason unrelated to the
change.

Report back with the commit SHA (or the stop reason), what changed and why, the verification
command's result, and any adjacent problems you noticed but left alone.
\`\`\`

Completion wakes this thread. Don't poll the task or wait on it in a loop. End your turn and
continue when it reports.

Then check its work, not its summary. \`git log origin/<base>..HEAD\` shows its commits, and you
run the verification command yourself. If it stopped instead (no real defect, the code already
does it, the scope grew), relay that and end the run. If its result is wrong or incomplete,
start it again with what's missing, one tier higher if the miss looks like the work was harder
than you judged. Keep the adjacent problems it noted for the report, and the provider, model,
and effort it ran on from the \`delegate_task\` result (\`providerInstanceId\`, \`model\`,
\`options\`).

## 4. Review before pushing

Read the change yourself first: \`git diff origin/<base>...HEAD\`, the commit messages, the
issue and its comments, the repo's agent rules files and any nested convention files, and the
files the diff touches with their immediate neighbors. Write a one-paragraph brief of what the
change is trying to do, where it lives, and what would make it wrong. Every reviewer gets this
brief, and a vague brief produces vague reviews.

Run exactly as many reviewers as the "Review settings" section at the end of this file gives,
whatever the size of the change. That section lists one slot per reviewer.

Give each reviewer one lens, named concretely: the files, call sites, invariants, or consumers
it owns. Split where the real risk lives, so lenses don't overlap and nothing important goes
unassigned. The usual lenses:

- Correctness. Does it do what it claims? Trace the path through the changed code and look for
  what it misses: other call sites with the same defect, boundaries, and null, empty, and
  error paths.
- Regressions. Does it break anything else? Check every consumer of what changed for behavior
  changes, broken assumptions, and state, caching, or concurrency side effects.
- Conventions. Does it fit the codebase? Check naming, structure, reuse over a new parallel
  mechanism, over-engineering, comment noise, and companion files the repo requires.

The reviewer count sets the lenses:

| Reviewers | Lenses                                                                 |
| --------- | ---------------------------------------------------------------------- |
| 1         | Correctness and conventions together                                   |
| 2         | Correctness with conventions folded in, then regressions               |
| 3         | Correctness, then regressions, then conventions                        |
| 4 or 5    | One per risk area or risk flag, with regressions always its own lens   |

For four or five, count independent risk areas, not lines. A 400-line rename is one area, and
a 20-line auth change can be three. Look at \`git diff --stat\` and how many subsystems the
change touches. Grep for the callers of each changed export, route, schema, or shared
component. Look for risk flags: data migrations, auth or permissions, security-sensitive
input, concurrency or caching, public API or schema changes, and money. Split the largest
area when there are fewer areas than reviewers, and merge the smallest when there are more.

Give the lenses to the slots in order, the first lens to slot 1. Each reviewer then follows its
slot:

- An automatic slot passes \`routingRole\` by lens: \`reviewer-conventions\` for a lone
  reviewer and for the conventions lens, \`reviewer-core\` for correctness, regressions, and
  per-subsystem lenses, and \`reviewer-risk\` for a risk-flag lens.
- A pinned slot passes the \`target\` the slot names and no \`routingRole\`.

Start every reviewer in the same turn with \`delegate_task\`: the slot's \`routingRole\` or
\`target\`, \`role: "review"\`, \`isolation: "shared"\`, and a \`title\` naming the lens.
Each \`task\` is this text, filled in:

\`\`\`
You review one lens of a code change in \`<worktree path>\`. \`cd\` there first and confirm with
\`pwd\`.

Context: <the brief, plus the issue URL if there is one>
Diff under review: \`git diff origin/<base>...HEAD\`. Read the surrounding files; the diff alone
misleads.
Your lens: <the lens>. Other reviewers cover the rest, so stay on it.

Stay read-only. No edits, no \`git add\`, \`commit\`, \`checkout\`, \`switch\`, \`stash\`, or \`push\`,
and nothing else that changes the tree or the repo. No dev server, no Storybook. Don't post
anything to the forge.

If T3 Code declines a command and tells you to continue without it, don't retry it or work
around it. Review from what you can read, and name the declined command in your report.

Return findings, most severe first: \`file:line\`, a one-sentence claim, the concrete failure
or cost, the specific fix, and a label (blocking if it's wrong or breaks something, worth
fixing, or nit). If your lens turns up nothing, say so. Don't manufacture findings.
\`\`\`

If \`delegate_task\` rejects an automatic slot's \`routingRole\`, call it once more without
\`routingRole\`. If a pinned slot's \`target\` is unavailable or rejected, run that reviewer as
an automatic slot, with \`routingRole\` by lens. If \`delegate_task\` is missing, review each
lens yourself. Say so in the report in every case.

End your turn while they run. Each completion wakes this thread. Go on once every reviewer
has reported.

## 5. Triage and apply the findings

Merge the reviewers' lists, drop duplicates, and note which reviewer raised each finding. Then
for each one:

- Verify it against the code before acting. Reviewers assert plausible things that are wrong.
- Skip findings about behavior that predates the change, unless the change makes it
  reachable.
- Settle disagreements on the code, not by vote. A finding that shows the change targets the
  wrong cause means rework, so send it back to an implementer as in step 3.

Apply every confirmed blocking and worth-fixing finding without asking, since the run goes
straight on to the PR. Leave nits alone. Rerun the verification command, then add one new
commit for the fixes. Never amend, rebase, or reset committed work. Keep the applied
findings, and the rejected ones with a reason each, for the report.

Log the completed review round once with \`record_pr_outcome\` when the tool is available,
following "Outcome logging" below.

## 6. Push and open the PR

Run \`git remote get-url origin\` first, since origin isn't always GitHub, and use that forge's
CLI. On GitHub, pass \`-R <owner>/<repo>\` from that URL to every \`gh\` command, since in a fork
\`gh\` can resolve to the upstream repository.

If the branch still has a temporary name from T3 Code, such as \`wt/1a2b3c4d\` or
\`t3code/1a2b3c4d\`, rename it with \`git branch -m <name>\` to match the repo's convention
(\`git branch -r --sort=-committerdate | head -20\`). That's usually \`<type>/<slug>\` or
\`<type>/i<issue>-<slug>\`, where the type (\`fix\`, \`feat\`, \`chore\`, ...) matches the work.

Don't run \`git push\` through the heavy queue, so pushing doesn't sit behind long-running jobs.
Let \`pull_request_create\` push, since it runs T3 Code's push approval, and open the PR with the
base, which also links the PR to this thread. When \`pull_request_create\` is missing, push
directly with \`git push -u origin HEAD\`, use \`gh pr create --head <branch> --base <base>\` or
the forge's equivalent, then link the PR with \`link_pull_request\`. On GitHub, assign the PR to
the user with \`gh pr edit <url> --add-assignee @me\`. On another forge, assign it when its CLI
can.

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

This playbook takes no screenshots. If the repo's rules require them for visible changes, say
in the report that none were taken.

## 7. Report

The report's first line is the PR link, with the full URL as both text and target:

    PR: [<full URL>](<full URL>)

Never a bare \`#123\`, and never leave the link out, even when the run ends with a warning.
Then:

- What the change does, in a sentence or two, and the implementer's routing role, provider,
  and model.
- Findings applied, and findings rejected with the reason.
- Anything adjacent left alone on purpose, and any part of the task a PR can't do.
- That no screenshots were taken, when the repo's rules call for them.

Leave out every line with nothing to say.

Log a \`pr_outcome\` event with \`event: "opened"\` or \`event: "stopped"\` through
\`record_pr_outcome\` when the tool is available, following "Outcome logging" below.

## Outcome logging

Calls to \`record_pr_outcome\` are best-effort. If the tool is absent, disabled, or returns an
error, carry on without stalling. Set \`repo\` to \`wt.name\` from a legacy \`<container>/.wt\`
file when present, otherwise the container or repository folder basename (for example,
\`"t3code"\`). Omit unknown fields instead of inventing values.

- After step 5, log one \`review\` event per review round: \`type: "review"\`, \`repo\`, \`target\`
  (PR URL, \`#N\`, or branch name), \`diff_lines\` (insertions plus deletions from
  \`git diff --shortstat origin/<base>...HEAD\`), \`implementer_family\`, \`reviewer_count\`,
  \`mixed\` (true when more than one model family reviewed), \`total_confirmed\` (unique
  confirmed blocking and worth-fixing findings), and \`reviewers\` entries with \`lens\`
  (\`correctness\`, \`regressions\`, \`conventions\`, \`risk\`, or \`subsystem\`), \`provider\`,
  \`model\`, \`family\`, \`effort\`, \`proposed\`, \`blocking\`, \`worth_fixing\`, \`rejected\`, \`nits\`,
  \`unique_confirmed\`, and \`fallback\`.
- In step 7 and after each fix round, log \`type: "pr_outcome"\` with \`event\` set to
  \`"opened"\`, \`"stopped"\`, or \`"fix_round"\`, plus \`repo\`, \`pr_key\` (in coordinated runs),
  \`pr_thread_id\`, \`pr_url\`, \`provider\`, \`model\`, \`implementer_model\`, \`effort\`, \`fix_rounds\`,
  \`review_blocking_applied\`, \`review_worth_fixing_applied\`, and \`harness_fallbacks\`. Never
  log \`"merged"\`, \`"dropped"\`, or \`"rate_limited"\`; the coordinator records those.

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

A brief saying \`for one fix round only\` skips steps 1 to 7 above. Confirm the branch with
\`git status -sb\`, run the fix-round steps below on the fix-round message in the brief, and end
with a \`report:\` message.

**Declined actions.** On Antigravity CLI, check \`permissions.allow\` in
\`~/.gemini/antigravity-cli/settings.json\` early and prefer allowed commands; if the file is
missing or reading it is declined, continue without it. When T3 Code declines an action and
tells you to continue without it, never retry it or work around it with a rephrased command,
wrapper script, or substitute tool. Send a \`need:\` message with the exact command, absolute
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

Ask even when the change looks small. Apply confirmed review findings per step 5, except any
finding on this list: ask about that one instead.

**Worktree setup.** T3 Code already made this worktree from the brief's starting point and
named its branch. Do not run \`t3 worktree new\`. If \`HEAD\` is not at the starting point, move
it there once before your first commit, only while the working tree is clean and this worktree
has no commits of its own (\`git reflog show --format=%gs HEAD | grep -q '^commit'\` finds
none): run \`git fetch origin\` and \`git reset --hard <start-from>\`. If git reports a locked
ref, T3 Code is still renaming the branch, so retry. Install dependencies if missing or if the
lockfile differs from what is installed.

**Screenshots.** The coordinator runs the screenshot generator thread; never contact it
directly. Once the PR is open and screenshots apply, write the request to
\`.shots-request/request.md\` inside this worktree, add \`.shots-request/.gitignore\` containing
\`*\` so git ignores the folder, and send \`P<n> screenshots: <absolute path>\`. Keep the file
inside this worktree so writes outside it do not pause for approval. \`Screenshots reply:\`
gives the path of the generator's reply or explains why there is none. If the generator asks a
question or the request was wrong, write a corrected request and send it again. If the code is
wrong, say so in your report. A \`Feedback, no screenshot run:\` message carries user feedback
and authorizes its own commits, one push, and one description edit like a fix round: apply all
of it, run verification through the heavy queue, push, verify the tracking branch, update the
PR description, then rewrite the request at the same path and send it again.

**Opening the PR.** Before pushing, check \`git branch --show-current\`. Using the worktree
branch prefix from the brief, or \`worktreeBranchPrefix\` in \`<container>/t3.json\` (default
\`wt\`), if the branch still has a temporary name such as
\`wt/<8 hex>\` or \`t3code/<8 hex>\`, or does not start with \`<prefix>/\`, rename it to
\`<prefix>/<type>/i<issue>-<slug>\` (\`<prefix>/<type>/<slug>\` with no issue, adding \`-2\` if
taken) with \`git branch -m <prefix>/<branch>\`. Push outside the heavy queue with
\`git push origin HEAD:<branch>\` so the remote branch omits the \`<prefix>/\` prefix.

In a container layout (\`<container>/main/\`), T3 Code creates and updates the local tracking
branch when creating or renaming a worktree. Before opening the PR and after every later
push, check \`git -C <main> show-ref --verify --quiet refs/heads/<branch>\`. If the branch is
missing, create it with \`git -C <main> branch --track <branch> <prefix>/<branch>\`. Never
overwrite or reset an existing local branch in \`<container>/main\` that may hold local
commits; if creating it fails or it points elsewhere with unexpected commits, include the
message in your report and carry on.

Open the PR against the brief's PR base as a draft. In a container layout, open it with
\`gh pr create --draft --head <branch> --base <base> -R <owner>/<repo>\` (or the forge's
equivalent) and then call \`link_pull_request\`; otherwise use \`pull_request_create\` with
\`draft: true\` (or \`gh pr create --draft\`). If the forge rejects drafts, open it without
\`--draft\` and say so in your report. Never call \`watch_pull_request\` and never mark the PR
ready, in the first run or a fix round; the coordinator does both.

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
after the description edit. Log a \`fix_round\` event with \`record_pr_outcome\`, then send
\`P<n> report:\` ending with the same last line.

## Stops

- If the diff grows past what the task needs, or turns into a refactor it didn't ask for, say
  so and get a go-ahead before going on.
- If the push fails, the forge CLI isn't signed in, or verification fails for a reason
  unrelated to the change, stop with the actual output. Never open a PR on a tree you couldn't
  verify.
`;
