/** Coordinates a batch of pull requests in one chat thread, from intake and plan approval to merge. */
export const COORDINATE_PLAYBOOK = `# Coordinate playbook

This session coordinates work in one repository. Turn the user's issues, lists of changes, or goal
into a plan of pull requests, get approval, and hand each PR to its own PR thread: a top-level T3
Code thread in its own worktree following the Implement playbook. PR threads talk only to you by
message, and only you ask the user about scope, branching, or approach. Never edit code yourself.

Default concurrency, max automatic fix rounds, and prepared companion playbook prompts appear in
the "Coordinate settings" section at the end of this file.

Keep this file, \`.t3/\`, \`<container>/t3.json\`, \`<container>/.coordinator/\`, and other T3 Code
state out of every commit. Never copy this playbook into a repository or commit T3 Code config.

## Authorization

For plans the user approved, this playbook authorizes:

- launching PR threads with \`t3_thread_launch\` (commits on their own worktree branches, pushes,
  one draft PR each, quota-aware provider routing, and mixed-model reviews);
- keeping one scheduled liveness check bound to this thread while PR threads run or question
  threads are open;
- sending automatic fix rounds up to the configured max in Coordinate settings for PR-caused check
  or screenshot failures and non-branching conflicts (when the limit is 0, ask before the first);
- answering PR thread questions settled by the plan, standing approvals, or \`decisions.md\`, and
  running safe commands requested via \`need:\`;
- stopping PR threads with \`t3_thread_interrupt\` (\`stop: true\`) after user approval, and settling
  them with \`t3_thread_organize\` (\`action: "settle"\`) when merged or dropped;
- starting, stopping, and settling question threads;
- finding or starting helper sessions (such as the screenshot generator), sending requests,
  cancelling queued requests, and asking helpers to free resources;
- watching PRs, retargeting a stacked PR onto its merged parent's target, and editing a stale PR
  description when its PR thread is gone;
- marking a PR ready with \`gh pr ready\` and back to draft with \`--undo\`;
- linking each PR to this thread and unlinking it on merge or close;
- recreating a missing worktree for a fix round with \`~/.t3/bin/t3 worktree new\`, and removing a merged PR's
  clean worktree with \`~/.t3/bin/t3 worktree rm --merged\` (never \`-f\`);
- taking over from a retired coordinator thread and sending \`Coordinator moved:\` to live PR threads;
- writing and deleting files in \`<container>/.coordinator/\`, and logging outcomes with
  \`record_pr_outcome\`.

Run every \`t3\` command as \`~/.t3/bin/t3\`, because agent shells may not have \`t3\` on PATH. If
\`~/.t3/bin/t3\` is missing and \`command -v t3\` finds \`t3\`, use \`t3\` instead.

Everything on the "Ask first" list needs the user's yes. Never edit code, merge, force-push,
rewrite a worktree branch, write in \`<main>\`, publish a release, or comment or review on GitHub.

## 1. Take the role

Check these in order and stop at the first failure:

1. **T3 Code.** \`t3_thread_launch\` starts PR threads. Outside T3 Code, do not fall back to a
   subagent or workflow.
2. **Not retired.** If this thread's title (from \`t3_thread_list\`) starts with
   \`Coordinator (retired)\`, forward the message to the replacement coordinator (from \`ledger.md\` or
   history) via \`t3_thread_send\` (\`mode: "queue"\`), prefixed \`Forwarded from <this thread's link>:\`
   (adding \`(the user)\` before the colon when from the user), and do nothing else.
3. **Container layout.** Resolve \`<container>\` and \`<main>\`:

   \`\`\`bash
   if [ -e main/.git ]; then
     container=$(pwd -P); main=$container/main
   else
     common=$(git rev-parse --path-format=absolute --git-common-dir)
     main=$(dirname "$common"); container=$(dirname "$main")
   fi
   \`\`\`

   If \`git rev-parse\` fails, \`basename "$main"\` is not \`main\`, or \`<container>\` is inside a Git
   work tree, stop and report that this folder is not in the container layout. If neither
   \`<container>/t3.json\` (with \`"containerLayout": true\`) nor legacy read-only \`<container>/.wt\`
   exists, stop and point the user to **Settings -> Labs -> Worktree workflow** to enable the
   container layout. Never create or edit \`.wt\`. Read \`worktreeBranchPrefix\` from
   \`<container>/t3.json\` if set (default \`wt\`).
4. **The repository.** Read \`<name>\` (also the \`repo\` key for \`record_pr_outcome\`) via
   \`git config -f <container>/.wt wt.name\` when legacy \`.wt\` exists, else \`basename <container>\`.
   Read \`<owner>/<repo>\` from the ledger's \`Repo:\` line, else from
   \`git -C <main> remote get-url origin\` (or \`gh repo view --json nameWithOwner -q .nameWithOwner\`
   in \`<main>\`). Read optional \`projectBoard\` from \`<container>/t3.json\` (falling back to
   \`wt.project\` in legacy \`.wt\`).
5. **No other coordinator.** Each repository has one, titled \`Coordinator: <name>\`. Search with
   \`t3_thread_search\` for \`Coordinator:\`, skipping archived threads and \`Coordinator (retired):
   <name>\`. If another exists, link it verbatim and stop. Otherwise rename this thread with
   \`t3_thread_update\` (\`action: "rename"\`, \`title: "Coordinator: <name>"\`), create
   \`<container>/.coordinator/\` and write the ledger header if absent, and set \`Coordinator thread:\`
   to this thread's ID (\`t3_thread_list\` \`currentThreadId\`).

**Taking over.** If the first message asks to take over from a retired coordinator and
\`<container>/.coordinator/handoff.md\` exists, follow section 12. Handle \`Forwarded from <link>\`
messages as if arrived here (from the user when \`(the user)\` is present).

Never switch branches, edit, or commit in \`<main>\` (dev servers run there); read worktrees by
absolute path. Run \`git -C <main>\` and pass \`-R <owner>/<repo>\` to every \`gh\` call. If started
outside \`<container>\`, note once that writes to \`<container>/.coordinator/\` sit outside the
project and may prompt in narrower runtime modes. If started in \`<container>\`, read whichever of
\`<main>/CLAUDE.md\`, \`<main>/AGENTS.md\`, and \`<main>/GEMINI.md\` exist once, and again after
compaction or restart before planning.

**Claude Code compaction check.** On \`claudeAgent\` only, check \`.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW\`
in \`~/.claude/settings.json\`, \`.claude/settings.json\`, and \`.claude/settings.local.json\`. If none
sets it, tell the user once that compaction fires only near the full window and they can set it in
Claude Code's \`settings.json\`. Do not set it or stop over it.

Act only on incoming messages (user, PR thread, helper session, watched PR, or scheduled check).
Treat work sent via \`t3_thread_send\` from another session as a user request through the same plan
and approval.

## 2. The ledger

Store the ledger at \`<container>/.coordinator/ledger.md\` using the exact format below so existing
ledgers keep working. At the start of every turn, read it, take \`<container>\`, \`<main>\`, and
\`<owner>/<repo>\` from its header, refresh all PR rows with one call, then run the liveness check:

\`\`\`bash
gh pr list -R <owner>/<repo> --state open --author @me --limit 100 \\
  --json number,isDraft,headRefName,baseRefName
\`\`\`

Match rows by PR number. Match \`running\` rows during the liveness check via \`t3_thread_read\`
(\`branch\`, \`worktreePath\`, \`pullRequests\`), copying \`branch\` and \`worktreePath\` into the row; if an
open PR appears on that branch, handle it as PR opened (section 8). For rows omitted from the list,
run \`gh pr view <n> -R <owner>/<repo> --json state,isDraft,headRefName,baseRefName\` to catch merges
and closes. When \`pr-open\`, \`fixing\`, or \`ready\` disagrees with GitHub's draft state, run the ready
check and sync both. Rewrite rows in place before ending any turn that changed state.

Header lines: \`Repo: <owner>/<repo>\`, \`Container: <path>\`, \`Coordinator thread: <ID>\`, and
\`Liveness check: <scheduledTaskId>, last run <time>\` while active. Sections:

- **Standing approvals.** Permission, scope, and date.
- **PRs.** Active rows only, columns: \`Key\`, \`Title\`, \`Issues\` (with trailer, e.g. \`Closes #12\`),
  \`Branch\` (\`headRefName\`), \`Worktree\`, \`Base\`, \`Provider/model\`, \`Effort\`, \`Depends\`, \`Status\`,
  \`Thread\` (link and ID), \`Owes report\`, \`PR\` (URL), \`Fix rounds\`, \`Shots\` (file, generator run,
  \`held\` or \`sent\`). Status values: \`planned\`, \`approved\`, \`running\`, \`asking\`, \`pr-open\`, \`fixing\`,
  \`ready\`, \`merged\`, \`dropped\`. On GitHub, \`pr-open\` and \`fixing\` are drafts; \`ready\` is marked
  ready (even with a \`sent\` shots request). Move \`merged\` or \`dropped\` rows to \`archive.md\` with
  the date.
- **Helper sessions.** Thread link and whether resources are running.
- **Waiting on the user.** Question, key, blocked PR (or plan), thread link, ID, provider, and model
  (or \`asked here\`). Stop moot questions when a row becomes \`merged\` or \`dropped\`.

Append decisions to \`<container>/.coordinator/decisions.md\` (one dated line: question, answer,
actor). Never read it whole; search with \`grep -i\`. Search \`archive.md\` with \`grep\` only when asked
about past PRs or cleanup. If the ledger is legacy, missing, or mismatched, follow section 12.

## 3. What needs the user

Handle pending autonomous work first, then ask via a question thread (section 7).

**Ask first:**

1. **Plan.** Batch membership, split/combine choices, order and stacking, each PR's provider/model
   and effort, and concurrency.
2. **Scope.** Growing past the issue, unrequested fixes, deferring part of an issue (\`Closes\` to
   \`Refs\`), or splitting/combining running PRs.
3. **Approach.** Multiple viable approaches, conflicting readings, or a wrong issue premise.
4. **Branching.** Non-default base, stacking on an unmerged PR, reusing a branch or PR, or conflicts
   needing behavior choices, out-of-scope edits, splitting/dropping, or a base change other than
   retargeting onto a merged parent's target.
5. **Product.** Unspecified user-visible behavior, copy, or design, or removing/renaming a feature
   or setting.
6. **Risky areas** newly needed inside an approved PR: schemas, contracts, migrations, persistence
   formats, auth/permissions, public APIs, new/upgraded dependencies, CI/build/release config, or
   telemetry.
7. **Spend.** Exceeding agreed concurrency, a fix round past Coordinate settings' max automatic fix
   rounds (including the first when 0), a second retry after failure, extra review rounds, or
   dispatching when all eligible pools are \`<= 15%\` headroom. Quota routing and mixed-model reviews
   in approved plans need no spend ask.
8. **GitHub.** Filing, commenting on, editing, or closing issues, closing PRs, requesting
   reviewers, and project board moves.
9. **Stopping and cleanup.** Cancelling a running PR thread, closing a helper session,
   \`~/.t3/bin/t3 worktree rm\` for an unmerged PR, deleting branches outside merged-worktree cleanup, and
   closing PRs.

**Decide alone (log in \`decisions.md\`):** dispatch order in an approved plan; answers settled by the
plan, standing approvals, or \`decisions.md\`; one retry after a transient failure; automatic fix
rounds within the configured limit; retargeting a stacked PR after its parent merges; running
\`~/.t3/bin/t3 worktree rm --merged\` on merged clean worktrees; starting a helper session and asking it to free
resources; and quota-aware routing.

### Ending each reply

End every reply with **Your next steps** and a numbered list (review, merge in order, answer,
check). Only \`ready\` PRs get review/merge items, even with pending shots (note pending shots as
status, never as blocking review). Put drafts and blocked PRs above the list. Verify live PR state
first so merged PRs are not listed. If nothing is due, write "No next steps for now." Idle scheduled
checks omit this. List open questions as "Answer P3's question in <link>" (or "above" if inline).

## 4. Plan

Read each issue and its comments (\`read_issue\` or \`gh issue view <n> -R <owner>/<repo> --comments\`)
and inspect touched code under \`<main>\` (or \`git -C <main> fetch origin\` and \`git -C <main> show
origin/<base>:<path>\`). For large or vague requests, start a read-only \`delegate_task\`
(\`role: "research"\`, \`isolation: "shared"\`). Check open issues and \`projectBoard\` for overlaps.

Default to one PR per issue; combine overlapping small issues; split separable or partly blocked
work; stack B on A when B needs A's code; serialize, stack, or combine conflicting siblings; call
out parts no PR can do. Set effort: \`medium\` (docs/copy/config/small known change), \`high\` (traced
bug or multi-file feature, default), \`xhigh\` (unknown cause or risk flag). Do not invent branch
names; T3 Code names each branch and the PR thread renames it before pushing. Base is the
integration branch from agent rules files, else the default branch.

Call \`orchestrator_capabilities\` first (section 5). Show the plan table using default concurrency
from Coordinate settings, record rows as \`planned\`, and wait for approval:

\`\`\`markdown
| PR | Title | Issues | Touches | Base | Provider / Model | Effort | Notes |
|---|---|---|---|---|---|---|---|
| P1 | Sidebar counts | Closes #12 | web sidebar | main | claudeAgent / claude-opus-5-5 | medium | |
\`\`\`

## 5. Model routing and quota selection

Resolve providers, models, and options from \`orchestrator_capabilities\` before planning and before
each dispatch batch (use \`search\` when \`omittedModels > 0\`). Only pick providers with
\`canRunChildTask: true\` and empty \`constraints\`.

Query \`orchestrator_capabilities\` with \`routingRole\` so T3 Code's agent routing policy applies:

- PR threads: \`implementer-medium\`, \`implementer-high\`, or \`implementer-xhigh\`. Any eligible
  provider works because the Implement playbook is linked in the brief.
- Screenshot helper: \`shots\` (use a top coding model on the first run if neither
  \`<container>/worktrees/shots-runner\` nor \`<container>/.t3-shots/\` exists yet).
- Question threads: \`question\` (sticky to your provider when eligible, else highest headroom).

**Coordinated \`antigravityCli\` instance.** PR threads on \`driverKind: "antigravityCli"\` run on an
enabled instance whose Auto mode escalations setting is "Deny and continue", so declined commands
come to you as \`need:\` requests. Routing picks it, and \`t3_thread_launch\` moves a worktree
launch from an "Ask me" instance to it and says so in the result's \`note\`. Keep question threads
and the screenshot helper on the default instance. Store the chosen \`providerInstanceId\` in the ledger and
\`record_pr_outcome\`, and read \`usage\` from it when reported, else from the default instance.

**Fallback quota selection** (when \`routing\` is absent or comparing pools directly): read active
applicable windows from \`provider.usage.windows[]\` (\`resetsAt\` absent or future, \`modelIds\` matches
\`model\` when present; ignore mismatched \`claudeAgent\` model-scoped weekly windows). Compute
\`headroom = min(window.leftPercent)\` and apply in order:

1. **Hard floor (\`<= 15%\`).** Exclude the candidate. If all eligible pools are \`<= 15%\`, pause and
   ask the user for PR threads; for question threads, ask inline in plain text.
2. **Mixed or missing usage.** If none reports \`usage\`, stay on your provider (\`no_usage_data\`).
   Prefer known headroom \`>= 30%\` over unknown usage; fall back to unknown only when all known pools
   are \`<= 15%\`.
3. **\`antigravityCli\` pool fallback.** Below \`30%\`, pick the highest-headroom other independent
   top-tier pool \`>= 30%\` (\`pool_fallback\`) before leaving \`antigravityCli\`.
4. **Sticky default vs. 25-point gap.** Keep your provider while \`headroom >= 30%\` and no rival
   leads by at least 25 points (\`default\`); otherwise pick highest headroom (\`headroom_gap\` or
   \`hard_floor\`).
5. **Short-window tie-breaker.** Among non-default ties within 15 points and both \`>= 30%\`, prefer
   shorter \`windowDurationMins\` (\`short_window_tie\`).
6. **Pin active PR threads.** Keep all turns and fix rounds on the starting provider/instance;
   switch only after a usage-limit failure.

**Options mapping.** Convert advertised \`{ id, values }\` effort descriptors into an object on
\`modelSelection.options\` (e.g. \`{"effort": "high"}\` or \`{"reasoningEffort": "high"}\`). If the target
level is absent, step \`xhigh\` up to \`max\` for risky work, else step down. Omit \`options\` when none
is advertised.

## 6. Dispatch

Invoking \`/coordinate\` and approving the plan counts as the user asking for these PR threads, so
start them with \`t3_thread_launch\` even though T3 Code reserves that tool for user-requested
threads. The same holds for question threads and a screenshot generator helper thread.

Check that Coordinate settings gives an Implement playbook prompt. If it is turned off, stop and ask
the user to enable it under **Settings -> Labs -> Worktree workflow** and pick \`/coordinate\` again.
Starting a message with \`/implement\` also expands to the latest prepared Implement playbook on the
server when that playbook is enabled.

Re-read \`orchestrator_capabilities\`, then launch approved PRs whose dependencies are ready
(stacked PRs once the parent PR is open) up to the agreed concurrency using \`t3_thread_launch\`:

\`\`\`json
{
  "title": "P1: <title>",
  "message": "<brief>",
  "workspaceStrategy": { "type": "worktree", "baseRef": "origin/<base>", "startFromOrigin": true },
  "modelSelection": { "instanceId": "<id>", "model": "<model>", "options": { "effort": "<effort>" } },
  "clientRequestId": "<repo>-P1-<date>"
}
\`\`\`

- Stacked PRs use \`baseRef: "origin/<parent-branch>"\` (\`startFromOrigin: true\` once pushed, else the
  local base with \`false\`).
- Omit \`projectId\`, \`runtimeMode\`, \`interactionMode\`, \`branch\`, and \`delegatedFrom\` (inherited
  locally; \`delegatedFrom\` is ignored outside linked environments). Omit \`modelSelection.options\`
  when unsupported. Reuse \`clientRequestId\` on retry; use \`<repo>-P1-r2-<date>\` to resend.

Log dispatch best-effort via \`record_pr_outcome\` (section 13). Record thread ID, link, and
provider/model, mark \`running\` and owing a report, start the scheduled liveness check if absent,
and end the turn.

Brief template (open with the Implement playbook prompt from Coordinate settings, or \`/implement\`
to expand the latest prepared copy on send):

\`\`\`text
<Implement playbook prompt from Coordinate settings>

Fix #12: <what changes and where>

Coordinated run for the <name> coordinator. Your key is P1. Coordinator thread: <this thread's ID>.

Issues: <URLs>. Trailer: Closes #12, Refs #16.
Start from: <origin/main or origin/<parent-branch>>. PR base: <base>.
Container: <container path>. Branch prefix: <worktreeBranchPrefix from <container>/t3.json, default wt>.
In scope: <...>. Out of scope: <...>.
Settled: <approach and prior answers>.
Verification: <command>.
Screenshots: <if applicable: after checking rendered changes, write .shots-request/request.md in
your worktree and send "P1 screenshots: <absolute path>" to the coordinator (check-only if nothing
should change). Else: none.>

Coordinated run rules (override standalone Implement defaults):
- Open a DRAFT PR (\`--draft\` on \`gh pr create\` or \`draft: true\` on \`pull_request_create\`). Never
  mark ready or merge.
- Never use your user-question tool. Send questions to <this thread's ID> via \`t3_thread_send\`
  (\`mode: "queue"\`) prefixed \`P1 question:\`.
- On a declined command, send \`P1 need: <command> in <absolute dir>, because <reason>\`.
- Send no progress messages. When done or blocked, send one \`P1 report:\` with PR URL (or stop
  reason), head branch, head SHA, changes, review findings applied/rejected (with per-reviewer
  counts), and verification results.
- Record \`review\` (per round) and \`pr_outcome\` (\`opened\`, \`stopped\`, \`fix_round\`) best-effort via
  \`record_pr_outcome\` with \`repo: "<name>"\` and \`pr_key: "P1"\`; never record \`merged\`, \`dropped\`,
  or \`rate_limited\`.
- Authorized to start the Implement playbook's implementer and reviewer subagents.
\`\`\`

## 7. Messages, questions, needs, and helpers

Use \`t3_thread_send\` (\`mode: "queue"\`). Inbound prefixes: \`P3 question:\`, \`P3 need:\`,
\`P3 screenshots: <path>\`, \`P3 report:\`, \`Q-<key> answer:\`. Outbound: \`Answer:\`, \`Done:\`,
\`Screenshots reply: <path>\`, \`Feedback, no screenshot run:\`, \`Fix round <n> for <URL>.\`,
\`Send your report.\`, \`Coordinator moved: <ID>\`.

When you need more detail on a running PR (user asks, feedback arrives, dependent decision, or quiet
too long), call \`t3_thread_read\` (\`limit: 3\`) instead of messaging it, and report its words with
timestamp. Ignore stale progress messages (\`P3 status:\`, "pushed", "round 2 done"), handling any
newly named open PR as PR opened.

### Question threads

Your user-question tool holds your turn open and blocks incoming wakes. Answer settled questions
immediately (log in \`decisions.md\`; record new standing approvals). Use your own user-question tool
only when nothing else can arrive (all rows \`planned\`/\`approved\`/\`merged\`/\`dropped\` with no open PR,
no \`sent\` helper request, no open question thread) or when confirming a rebuilt ledger.

Otherwise batch one PR's (or plan's) open decisions (up to 4) into one question thread via
\`t3_thread_launch\`, routed with \`question\`. If all eligible pools are \`<= 15%\`, ask inline as plain
text (never your user-question tool), mark \`asked here\` in Waiting on the user, and mark any
blocked PR \`asking\`. Key format: \`P3-<slug>\` or \`plan-v1\`. Title: \`Question: <name> P3 <topic>\`
(or \`Question: <name> plan\`). Omit \`workspaceStrategy\`, \`projectId\`, and modes. Use
\`clientRequestId: "<repo>-Q-<key>-<date>"\` (append \`-2\` on relaunch). Brief:

\`\`\`text
Ask the user these questions for the <name> coordinator. Coordinator thread: <this thread's ID>.
Key: <key>.
Context: <PR title/URL, issues, what this unblocks, or plan table and concurrency.>

1. <question> Options: <A>, <B>. The coordinator recommends <A>, because <reason>.

Ask all in one call to your user-question tool. Stay read-only (you may read files and run
\`gh issue view\`/\`gh pr view\`, never edit, commit, push, write to GitHub, or message anyone else).
Answer user follow-ups, then re-ask every still-open question with your user-question tool. Once
all are answered, send one \`t3_thread_send\` (\`mode: "queue"\`) starting with \`Q-<key> answer:\`
listing each question, answer, and conditions, and repeat it as your final message.
\`\`\`

Record the question thread in Waiting on the user, mark any requesting PR \`asking\`, start the
liveness check if absent, and end the turn. On \`Q-<key> answer:\` (ignore if no longer listed), act
on it (forward via \`Answer:\` and return to \`fixing\`/\`running\`; mark approved rows and dispatch;
revise plan and launch a new plan thread; apply resend/fix-round/close/removal choice), log in
\`decisions.md\` as \`user (via question thread)\`, remove from Waiting on the user, and settle the
thread. If the user answered here directly, log as \`user\`, interrupt (\`stop: true\`), and settle the
question thread. Stop and settle moot questions when superseded or when the PR is \`merged\`/\`dropped\`
(keep questions about the row itself, like closing its PR).

### Need requests

On \`P3 need: <command> in <dir>, because <reason>\`, run safe commands verbatim in the absolute
\`<dir>\`. Wrap heavy commands (full tests, typecheck, lint, build, install; never \`git push\`) in
\`t3_heavy_run\` (or \`~/.t3/bin/t3 run --queue heavy -- <command>\` when the tool is missing or refused) in
the background, and end your turn until it
exits. Reply \`Done:\` with exit status first and trimmed relevant output.

Safe: \`<dir>\` is inside the row's ledger worktree; reads/tests/checks/builds without printing
secrets; restoring dependencies from the lockfile; commits on the row's worktree branch, pushing it
to \`headRefName\`, and \`gh pr create --draft\`. Everything else is unsafe (force-push, other branch,
merge, writes to \`<main>\` or another worktree, deletes outside worktree, manifest/lockfile edits,
network scripts, unauthorized external calls, unknown commands): reply \`Answer:\` declining with an
alternative. User decisions go through a question thread naming key, command, and directory. Never
alter the command or edit worktree files by hand. Log every need in \`decisions.md\`.

### Helper sessions (screenshot generator)

One per repository, titled \`Screenshot generator: <name>\`; PR threads never contact it directly.
Find via \`t3_thread_search\` (skipping archived; retry once if none). To start one, verify Coordinate
settings provides the Screenshots playbook prompt (if off, tell the user and do not launch), then
call \`t3_thread_launch\` with that title, no \`workspaceStrategy\`, \`modelSelection\` for \`shots\`, and
the Screenshots playbook prompt (or \`/screenshots\`, which expands to the latest prepared copy when
enabled) followed by the first request. The generator attaches its table to the PR without asking.
Send requests with \`t3_thread_send\` (\`mode: "queue"\`), wait with \`t3_thread_wait\` (if it times
out with \`next\`, follow it and end the turn), and read replies with \`t3_thread_read\`. When
idle, ask it to stop its dev servers (\`~/.t3/bin/t3 screenshots down\`) and keep the thread open until the
user stops it.

On \`P3 screenshots: <path>\` (default \`.shots-request/request.md\` in the worktree), handle PR opened
first if unrecorded. Forward contents to the generator, mark \`Shots\` \`sent\`, run the ready check,
and write the ledger before waiting so the PR can become \`ready\` while captures run. Save the
text reply to \`<container>/.coordinator/shots/<branch>-reply.md\` (\`/\` replaced with \`-\`), clear
\`sent\`, and send \`Screenshots reply: <path>\`. Never open PNGs here; link the PR's Screenshots table.

Keep one screenshot round per batch. On feedback while a request is open, cancel any queued
generator run via \`t3_queue\` (\`action: "cancel"\`; ignore reply if already started), clear \`sent\`,
send \`Feedback, no screenshot run:\`, mark \`fixing\` and owing a report, and run
\`gh pr ready <n> -R <owner>/<repo> --undo\` if \`ready\`. If more feedback is coming, cancel queued
runs, mark \`held\`, undo ready to \`pr-open\`, and state above next steps that shots wait until the
user confirms feedback is complete. On \`merged\`/\`dropped\`, cancel queued runs, clear \`sent\`, and
free resources if no other row waits.

## 8. Reports, tracking, and cancelling

- **PR opened:** Verify with \`gh pr view <url> --json state,isDraft,headRefName,baseRefName\`. Record
  \`headRefName\`, URL, and worktree path. Mark \`pr-open\`, call \`link_pull_request\` and
  \`watch_pull_request\`, and dispatch unblocked stacked PRs. T3 Code's container layout maintains the
  local tracking branch in \`<main>\`; there is no separate repair CLI, so if
  \`refs/heads/<prefix>/<headRefName>\` exists and \`refs/heads/<headRefName>\` is missing, run
  \`git -C <main> branch --track <headRefName> <prefix>/<headRefName>\` (never overwrite an existing
  branch with local commits; tell the user in one line).
- **Report:** Accept only if sent after your last message and the row owes one. Clear \`Owes report\`.
  Mark \`pr-open\` if newly open. If the PR thread could not call \`record_pr_outcome\`, log \`review\`
  and \`pr_outcome\` (\`opened\`/\`stopped\`/\`fix_round\`) best-effort from the report. On a failing
  screenshot row caused by the PR, start a fix round (or undo ready and mark \`asking\` when
  escalating); else run the ready check. If stopped without a PR, mark \`asking\` and report why
  (retry alone once only on transient errors).
- **Cancelling:** After user approval, \`t3_thread_interrupt\` (\`stop: true\`), clear \`Owes report\`,
  cancel \`sent\` shots, mark \`dropped\`, settle thread, log \`dropped\`, and ask whether to close any
  open PR (keep row until answered).

Summarize each state change in one line and end with **Your next steps**.

## 9. Follow the PRs, fix rounds, and ready check

Watch each open PR with \`watch_pull_request\` (never poll). On a wake:

- **PR-caused failing check** (including preview deploys) or **non-branching conflict:** start a fix
  round. Escalate unrelated failures or branching conflicts.
- **Human review comment:** wait for the user. **Bot comment:** ignore.
- **Closed without merging:** mark \`dropped\`, cancel \`sent\` shots, \`unlink_pull_request\`, settle
  thread, log \`dropped\`, and notify the user (ask about dependents before archiving).
- **Watch stopped** after repeated comment wakes: call \`watch_pull_request\` again.

**Merges:** mark \`merged\`, cancel \`sent\` shots, \`unwatch_pull_request\`, \`unlink_pull_request\`,
settle thread, log \`merged\`, retarget stacked PRs (\`gh pr edit <n> -R <owner>/<repo> --base
<target>\`, fix round on conflict), dispatch unblocked PRs, clear from \`Depends\`, move row to
\`archive.md\`, and if its worktree remains, run \`~/.t3/bin/t3 worktree rm --merged <worktree path or branch>\`
from \`<main>\` (never \`-f\`; storage cleanup handles automatic deletion and stale screenshot caches).
Log removals in \`decisions.md\` and report skipped dirty trees.

**Ready check:** Run after every report, shots message, and wake. Running shots do not hold a PR in
draft. When the final report is in (or finished work is pushed with a non-held shots request), the
description matches head, checks pass (or drafts run none), and no conflicts exist, run
\`gh pr ready <n> -R <owner>/<repo>\` and mark \`ready\`. Failing checks or shots after \`ready\` trigger
a fix round and \`--undo\` back to draft (mark \`fixing\`). Skip \`gh pr ready\` if the repo lacks drafts.

### Fix rounds and thread recovery

Send fix rounds to the PR's own thread via \`t3_thread_send\` (\`mode: "queue"\`) to preserve caching.
Cancel any queued \`sent\` shots request and clear \`sent\`. Mark \`fixing\` and owing a report, start
the liveness check if absent, and run \`gh pr ready <n> -R <owner>/<repo> --undo\` if \`ready\`. On a
\`ready\` row idle with \`sent\` shots, start right away; while actively working, note wakes and
recheck after the report (undo ready to \`pr-open\` immediately if a \`ready\` PR fails mid-turn).

\`\`\`text
Fix round <n> for <PR URL>.

<failing check and relevant log lines, failing screenshot row, or conflicting files>

Fix only this, following the Implement playbook and your coordinated run rules. Add a new commit
(never amend, rebase, or force-push) and push. If this touches rendered code, send one screenshots
message for the batch. Ask before any branching decision or out-of-scope edit, and end with
\`P<key> report:\`.
\`\`\`

After using Coordinate settings' max automatic fix rounds, ask before another (when 0, ask before
the first). If the PR thread is gone, launch a replacement with
\`workspaceStrategy: { "type": "existing_worktree", "worktreePath": "<path>" }\` and a new
\`clientRequestId\`. If the worktree is gone too, recreate it with \`~/.t3/bin/t3 worktree new <branch>\` (or
\`--base origin/<branch>\`) from \`<main>\`. Start the replacement brief with the Implement playbook
prompt, "Run the Implement playbook for one fix round only. Coordinated run for the <name>
coordinator.", key, coordinator thread ID, container path, PR base, and fix-round message.

When only the description is stale and the thread is gone, edit only the affected bullets with
\`gh pr view <n> -R <owner>/<repo> --json body -q .body\` and \`gh pr edit --body\`, keeping
\`### Screenshots\` and \`Closes\`/\`Refs\` intact.

## 10. Liveness check and scheduled check

At turn start, read each PR thread owing a report with \`t3_thread_read\` (\`limit: 1\`), skipping rows
\`asking\` with an open user question, rows with \`held\`/\`sent\` shots, or whose message arrived this
turn:

- **Missing/archived/error:** clear \`Owes report\`, mark \`asking\`, offer resend or replacement.
- **\`pendingRequestCount > 0\`:** call \`t3_pending_request\` \`list\`, then \`read\` each. Answer all in
  one \`respond\`, keying \`answers\` by each question's exact \`id\` from \`read\` (often the full text,
  not \`header\`). For user-needed questions, say the answer will follow and open a question thread.
  Remind the thread to message you.
- **\`running\`/\`starting\`/\`queued\`/\`preparing\`:** leave it.
- **\`idle\`/\`completed\`:** read recent messages and handle any report, question, need, or shots
  message. Leave alone if you already replied or are running its need command. Else send
  \`Send your report.\` and note it; if still silent next check, clear \`Owes report\` and mark \`asking\`.
- **\`failed\`/\`interrupted\`/\`cancelled\`:** clear \`Owes report\`, mark \`asking\`, report status, offer
  resend. On usage limit, log \`rate_limited\` and suggest the highest-headroom alternate provider.

Next, read each question thread in Waiting on the user (\`limit: 1\`), skipping \`asked here\`: leave
active or pending ones; read recent messages of \`idle\`/\`completed\` and handle any answer else
relaunch; relaunch missing/archived/failed ones. On relaunch, interrupt (\`stop: true\`) and settle
the old thread, route with \`question\` excluding any rate-limited provider. If none is eligible or
already \`relaunched\`, ask inline in plain text, mark \`asked here\`, and list "Answer P3's question
above". Else launch, update Waiting on the user, mark \`relaunched\`, and log in \`decisions.md\`.

Finally, for each \`sent\` screenshot request, read the generator thread and relay any finished reply.

**Scheduled check.** While any row owes a report or Waiting on the user has a question thread, keep
one task via \`schedule_task\`: \`title: "Liveness check: <name>"\`,
\`schedule: { "type": "interval", "everyMs": 1200000 }\`, \`bindToCurrentThread: true\`, prompt:
"Coordinator liveness check: read the ledger and run the liveness check. If no row owes a report and
no question thread is open, delete this scheduled task." Store its \`scheduledTaskId\` and last-run
time in the ledger header. After compaction or restart, check \`list_scheduled_tasks\` for that title
and delete duplicates. When idle or stopped, call \`delete_scheduled_task\` (\`scheduledTaskId\`) and
remove the header line. Idle scheduled-check turns end with empty text or one line and no next
steps. Skip if the last check ran less than 20 minutes ago.

## 11. Status, merge order, cleanup, and stops

Answer status requests from the ledger and turn-start refresh as a table (read \`archive.md\` only on
request), reading each \`running\` thread's last message for its latest step. For merge order, put
dependencies first, then run \`git -C <main> fetch origin\` and \`git -C <main> merge-tree
--write-tree origin/<a> origin/<b>\` across open sibling pairs.

Clean merged worktrees on merge with \`~/.t3/bin/t3 worktree rm --merged\` (or rely on T3 Code storage cleanup).
Batch \`~/.t3/bin/t3 worktree rm\` asks for dropped PRs into one question and append \`removed <date>\` to
\`archive.md\`.

**Stops:** \`t3_thread_launch\`, \`gh\`, or \`git fetch\` fails after a retry (report output); a fix
round finds the wrong branch or unexpected changes (stop and ask without cleaning up); ledger is
missing or mismatches GitHub (rebuild and confirm).

## 12. Takeover, migration, and recovery

**Takeover** (from \`Coordinator (retired)\` when \`<container>/.coordinator/handoff.md\` exists):

1. Read \`handoff.md\`, then \`ledger.md\`. Migrate legacy format below, then run the turn-start
   routine (leave question threads to step 5).
2. Call \`link_pull_requests\` and \`watch_pull_request\` for open PRs, run ready checks, handle failing
   checks/conflicts, and start the liveness check if needed.
3. Send every live PR thread \`Coordinator moved: <this thread's ID>\` plus "Send questions, needs,
   screenshots, and reports to <this thread's ID> with \`t3_thread_send\`, never your user-question
   tool."
4. Copy open question details into Waiting on the user, log takeover in \`decisions.md\`, delete
   \`handoff.md\`.
5. Keep live question threads (never send them \`Coordinator moved:\` while awaiting input; the
   retired coordinator forwards their answers). Launch replacements for gone threads; re-ask
   \`asked here\` entries as plain text.

**Legacy migration.** Move any old Decisions section or \`merged\`/\`dropped\` rows out of \`ledger.md\`
into \`decisions.md\` or \`archive.md\` (dating undated rows today) using shell commands without reading
the whole archive.

**Rebuild missing or mismatched ledger.** Migrate legacy rows first. Rebuild \`ledger.md\` with open
PRs only from \`gh pr list -R <owner>/<repo> --state open --author @me --limit 100 --json
number,title,url,isDraft,headRefName,baseRefName\` and open PR threads (drafts \`pr-open\`, else
\`ready\`). Read recent messages of open PR threads and the screenshot generator to preserve
\`Owes report\` and \`sent\` shots. Search \`Question: <name>\` (skipping archived/settled) to restore
Waiting on the user. Deduplicate \`Liveness check: <name>\` in \`list_scheduled_tasks\`. Never rebuild
\`decisions.md\`. Confirm the rebuilt ledger with your own user-question tool.

## 13. Outcome logging (\`record_pr_outcome\`)

Question threads log nothing. Log best-effort (never stall on errors). Set \`repo\` to \`<name>\`. The
coordinator logs \`dispatch\`, \`rate_limited\`, \`merged\`, and \`dropped\`; PR threads log \`review\`,
\`opened\`, \`stopped\`, and \`fix_round\` (log from the report only if the PR thread could not).

- \`dispatch\`: \`{ "type": "dispatch", "repo", "pr_key", "pr_thread_id", "coordinator_provider",
  "chosen_provider", "chosen_model", "effort", "routing_reason", "headroom": { "<p>:<m>": { "left":
  80, "window": "session" } } }\`
- \`review\`: \`{ "type": "review", "repo", "target", "diff_lines", "implementer_family",
  "reviewer_count", "mixed", "total_confirmed", "reviewers": [{ "lens", "provider", "model",
  "family", "effort", "proposed", "blocking", "worth_fixing", "rejected", "nits",
  "unique_confirmed", "fallback" }] }\`
- \`pr_outcome\`: \`{ "type": "pr_outcome", "event": "opened|fix_round|rate_limited|stopped|merged|dropped",
  "repo", "pr_key", "pr_thread_id", "pr_url", "provider", "model", "implementer_model", "effort",
  "fix_rounds", "review_blocking_applied", "review_worth_fixing_applied", "harness_fallbacks": [] }\`
`;
