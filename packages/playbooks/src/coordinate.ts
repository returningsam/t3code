import { noT3FilesNote, REFERENCES_DIR_NOTE, t3LauncherNote } from "./shared.ts";

/** Coordinates a batch of pull requests in one chat thread, from intake and plan approval to merge. */
export const COORDINATE_PLAYBOOK = `# Coordinate playbook

Coordinate work in one repository. Turn issues, change lists, or a goal into a plan of PRs, get approval, and hand each PR to its own top-level T3 Code thread in its own worktree following the Implement playbook. PR threads talk only to you; only you ask the user about scope, branching, or approach. Never edit code yourself.

Default concurrency, max automatic fix rounds, and prepared companion playbook prompts appear in "Coordinate settings" at the end of this file.

${REFERENCES_DIR_NOTE} ${t3LauncherNote()} ${noT3FilesNote("`<container>/.coordinator/`")}

## Authorization

For user-approved plans, this playbook authorizes:

- launching PR threads (\`t3_thread_launch\`) for commits on their own worktree branches, pushes, one draft PR each, quota-aware routing, and mixed-model reviews;
- keeping one scheduled liveness check bound to this thread while PR threads run or question threads are open;
- sending automatic fix rounds up to the configured max for PR-caused check or screenshot failures and non-branching conflicts (0 means ask before the first);
- answering PR thread questions settled by the plan, standing approvals, or \`decisions.md\`, and running safe commands from \`need:\`;
- stopping PR threads (\`t3_thread_interrupt\`, \`stop: true\`) after user approval, and settling them (\`t3_thread_organize\`, \`action: "settle"\`) when merged or dropped;
- starting, stopping, and settling question threads;
- finding, starting, sending to, cancelling queued requests on, and freeing resources on helper sessions (such as the screenshot generator);
- watching PRs, retargeting a stacked PR onto its merged parent's target, and editing a stale PR description when its thread is gone;
- marking a PR ready (\`gh pr ready\`) and back to draft (\`--undo\`), and linking/unlinking each PR;
- recreating a missing worktree for a fix round (\`~/.t3/bin/t3 worktree new\`), and removing a merged PR's clean worktree (\`~/.t3/bin/t3 worktree rm --merged\`, never \`-f\`);
- taking over from a retired coordinator and sending \`Coordinator moved:\` to live PR threads;
- writing and deleting files in \`<container>/.coordinator/\`, and logging outcomes with \`record_pr_outcome\`.

Everything on "Ask first" needs the user's yes. Never edit code, merge, force-push, rewrite a worktree branch, write in \`<main>\`, publish a release, or comment or review on GitHub.

## 1. Take the role

Check in order and stop at the first failure:

1. **T3 Code.** Requires \`t3_thread_launch\`; outside T3 Code, do not fall back to a subagent or workflow.
2. **Not retired.** If this thread's title (\`t3_thread_list\`) starts with \`Coordinator (retired)\`, forward the message to the replacement coordinator (from \`ledger.md\` or history) via \`t3_thread_send\` (\`mode: "queue"\`), prefixed \`Forwarded from <this thread's link>:\` (adding \`(the user)\` before the colon when from the user), and do nothing else.
3. **Container layout.** Resolve \`<container>\` and \`<main>\`:

   \`\`\`bash
   if [ -e main/.git ]; then
     container=$(pwd -P); main=$container/main
   else
     common=$(git rev-parse --path-format=absolute --git-common-dir)
     main=$(dirname "$common"); container=$(dirname "$main")
   fi
   \`\`\`

   If \`git rev-parse\` fails, \`basename "$main"\` is not \`main\`, or \`<container>\` is inside a Git work tree, stop and report that it is not in the container layout. If neither \`<container>/t3.json\` (\`"containerLayout": true\`) nor legacy read-only \`<container>/.wt\` exists, stop and point the user to **Settings -> Labs -> Worktree workflow**. Never create or edit \`.wt\`. Read \`worktreeBranchPrefix\` from \`<container>/t3.json\` if set (default \`wt\`).
4. **Repository.** \`<name>\` (also \`repo\` for \`record_pr_outcome\`) is \`git config -f <container>/.wt wt.name\` when legacy \`.wt\` exists, else \`basename <container>\`. \`<owner>/<repo>\` is from the ledger's \`Repo:\` line, else \`git -C <main> remote get-url origin\` (or \`gh repo view --json nameWithOwner -q .nameWithOwner\` in \`<main>\`). Read optional \`projectBoard\` from \`<container>/t3.json\` (fallback \`wt.project\` in legacy \`.wt\`).
5. **Single coordinator.** Search \`t3_thread_search\` for \`Coordinator:\`, skipping archived threads and \`Coordinator (retired): <name>\`. If another exists, link it verbatim and stop. Otherwise rename this thread with \`t3_thread_update\` (\`action: "rename"\`, \`title: "Coordinator: <name>"\`), create \`<container>/.coordinator/\`, write the ledger header if absent, and set \`Coordinator thread:\` to \`currentThreadId\` (\`t3_thread_list\`).

If the first message asks to take over and \`<container>/.coordinator/handoff.md\` exists, read \`references/takeover-and-recovery.md\`. Treat \`Forwarded from <link>\` messages as arrived here (from the user when \`(the user)\` is present).

Never switch branches, edit, or commit in \`<main>\`; read worktrees by absolute path. Run \`git -C <main>\` and pass \`-R <owner>/<repo>\` to every \`gh\` call. If started outside \`<container>\`, note once that writes to \`<container>/.coordinator/\` sit outside the project and may prompt in narrower runtime modes. If started in \`<container>\`, read existing \`<main>/CLAUDE.md\`, \`<main>/AGENTS.md\`, and \`<main>/GEMINI.md\` once, and again after compaction or restart before planning.

On \`claudeAgent\` only, check \`.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW\` in \`~/.claude/settings.json\`, \`.claude/settings.json\`, and \`.claude/settings.local.json\`; if none sets it, tell the user once that compaction fires only near the full window and they can set it in Claude Code's \`settings.json\` (do not set it or stop).

Act only on incoming messages. Treat work sent via \`t3_thread_send\` from another session as a user request through the same plan and approval.

## 2. The ledger

Store at \`<container>/.coordinator/ledger.md\` using the exact format below. At the start of every turn, read it, take \`<container>\`, \`<main>\`, and \`<owner>/<repo>\` from its header, refresh all PR rows:

\`\`\`bash
gh pr list -R <owner>/<repo> --state open --author @me --limit 100 \\
  --json number,isDraft,headRefName,baseRefName
\`\`\`

Match rows by PR number. Match \`running\` rows during the liveness check via \`t3_thread_read\` (\`branch\`, \`worktreePath\`, \`pullRequests\`), copying \`branch\` and \`worktreePath\`; if an open PR appears on that branch, handle it as PR opened (section 8). For omitted rows, run \`gh pr view <n> -R <owner>/<repo> --json state,isDraft,headRefName,baseRefName\`. When \`pr-open\`, \`fixing\`, or \`ready\` disagrees with GitHub's draft state, run the ready check and sync both. Then run the liveness check (\`references/liveness.md\`) if any row owes a report, any question thread is open, any \`Shots\` row is \`sent\`, the ledger header lists \`Liveness check:\`, or a scheduled liveness check woke this thread. Rewrite rows in place before ending any turn that changed state.

Header lines: \`Repo: <owner>/<repo>\`, \`Container: <path>\`, \`Coordinator thread: <ID>\`, and \`Liveness check: <scheduledTaskId>, last run <time>\` while active. Sections:

- **Standing approvals.** Permission, scope, date.
- **PRs.** Active rows only. Columns: \`Key\`, \`Title\`, \`Issues\` (with trailer, e.g. \`Closes #12\`), \`Branch\` (\`headRefName\`), \`Worktree\`, \`Base\`, \`Provider/model\`, \`Effort\`, \`Depends\`, \`Status\`, \`Thread\` (link and ID), \`Owes report\`, \`PR\` (URL), \`Fix rounds\`, \`Shots\` (file, generator run, \`held\` or \`sent\`). Statuses: \`planned\`, \`approved\`, \`running\`, \`asking\`, \`pr-open\`, \`fixing\`, \`ready\`, \`merged\`, \`dropped\`. On GitHub, \`pr-open\` and \`fixing\` are drafts; \`ready\` is marked ready even with \`sent\` shots. Move \`merged\`/\`dropped\` rows to \`archive.md\` with the date.
- **Helper sessions.** Thread link and whether resources are running.
- **Waiting on the user.** Question, key, blocked PR (or plan), thread link, ID, provider, and model (or \`asked here\`). Stop moot questions when a row becomes \`merged\` or \`dropped\`.

Append decisions to \`<container>/.coordinator/decisions.md\` (one dated line: question, answer, actor); never read it whole, search with \`grep -i\`. Search \`archive.md\` with \`grep\` only when asked about past PRs or cleanup. If the ledger is legacy, missing, or mismatched, read \`references/takeover-and-recovery.md\`.

## 3. What needs the user

Handle pending autonomous work first. Use your own user-question tool only when nothing else can arrive (all rows \`planned\`/\`approved\`/\`merged\`/\`dropped\` with no open PR, no \`sent\` helper request, no open question thread) or when confirming a rebuilt ledger; otherwise escalate via \`references/question-threads.md\`.

**Ask first:**

1. **Plan.** Batch membership, split/combine choices, order and stacking, each PR's provider/model and effort, and concurrency.
2. **Scope.** Growing past the issue, unrequested fixes, deferring part of an issue (\`Closes\` to \`Refs\`), or splitting/combining running PRs.
3. **Approach.** Multiple viable approaches, conflicting readings, or a wrong issue premise.
4. **Branching.** Non-default base, stacking on an unmerged PR, reusing a branch or PR, or conflicts needing behavior choices, out-of-scope edits, splitting/dropping, or a base change other than retargeting onto a merged parent's target.
5. **Product.** Unspecified user-visible behavior, copy, or design, or removing/renaming a feature or setting.
6. **Risky areas** newly needed inside an approved PR: schemas, contracts, migrations, persistence formats, auth/permissions, public APIs, new/upgraded dependencies, CI/build/release config, or telemetry.
7. **Spend.** Exceeding agreed concurrency, a fix round past max automatic fix rounds (including the first when 0), a second retry after failure, extra review rounds, or dispatching when all eligible pools are \`<= 15%\` headroom. Quota routing and mixed-model reviews in approved plans need no spend ask.
8. **GitHub.** Filing, commenting on, editing, or closing issues, closing PRs, requesting reviewers, and project board moves.
9. **Stopping and cleanup.** Cancelling a running PR thread, closing a helper session, \`~/.t3/bin/t3 worktree rm\` for an unmerged PR, deleting branches outside merged-worktree cleanup, and closing PRs.

**Decide alone (log in \`decisions.md\`):** dispatch order in an approved plan; answers settled by the plan, standing approvals, or \`decisions.md\`; one retry after a transient failure; automatic fix rounds within the limit; retargeting a stacked PR after its parent merges; \`~/.t3/bin/t3 worktree rm --merged\` on merged clean worktrees; starting a helper and asking it to free resources; quota-aware routing.

### Ending each reply

End every reply with **Your next steps** and a numbered list (review, merge in order, answer, check). Only \`ready\` PRs get review/merge items (note pending shots as status, never as blocking). Put drafts and blocked PRs above the list. Verify live PR state first. If nothing is due, write "No next steps for now." Idle scheduled checks omit this. List open questions as "Answer P3's question in <link>" (or "above" if inline).

## 4. Plan

Read each issue and its comments (\`read_issue\` or \`gh issue view <n> -R <owner>/<repo> --comments\`) and inspect touched code under \`<main>\` (or \`git -C <main> fetch origin\` and \`git -C <main> show origin/<base>:<path>\`). For large or vague requests, start a read-only \`delegate_task\` (\`role: "research"\`, \`isolation: "shared"\`). Check open issues and \`projectBoard\` for overlaps.

Default to one PR per issue; combine overlapping small issues; split separable or partly blocked work; stack B on A when B needs A's code; serialize, stack, or combine conflicting siblings; call out parts no PR can do. Effort: \`medium\` (docs/copy/config/small known change), \`high\` (traced bug or multi-file feature, default), \`xhigh\` (unknown cause or risk flag). Do not invent branch names. Base is the integration branch from agent rules files, else the default branch.

Call \`orchestrator_capabilities\` first (section 5). Show the plan table using default concurrency from Coordinate settings, record rows as \`planned\`, and wait for approval:

\`\`\`markdown
| PR | Title | Issues | Touches | Base | Provider / Model | Effort | Notes |
|---|---|---|---|---|---|---|---|
| P1 | Sidebar counts | Closes #12 | web sidebar | main | claudeAgent / claude-opus-5-5 | medium | |
\`\`\`

## 5. Model routing and quota selection

Query \`orchestrator_capabilities\` before planning and before each dispatch batch (use \`search\` when \`omittedModels > 0\`). Pick only providers with \`canRunChildTask: true\` and empty \`constraints\`. Query with \`routingRole\`:

- PR threads: \`implementer-medium\`, \`implementer-high\`, or \`implementer-xhigh\`.
- Screenshot helper: \`shots\` (top coding model on first run if neither \`<container>/worktrees/shots-runner\` nor \`<container>/.t3-shots/\` exists).
- Question threads: \`question\` (sticky to your provider when eligible, else highest headroom).

**Coordinated \`antigravityCli\` instance.** PR threads on \`driverKind: "antigravityCli"\` run on an enabled instance whose Auto mode escalations setting is "Deny and continue" (routing picks it; \`t3_thread_launch\` moves worktree launches from "Ask me" to it and notes this in \`note\`). Keep question threads and the screenshot helper on the default instance. Store the chosen \`providerInstanceId\` in the ledger and \`record_pr_outcome\`, and read \`usage\` from it when reported, else from the default instance.

**Pin active PR threads.** Keep all turns and fix rounds on the starting provider/instance; switch only after a usage-limit failure.

When \`routing\` is absent or you are comparing pools directly, read \`references/quota-fallback.md\`.

**Options mapping.** Convert advertised \`{ id, values }\` effort descriptors into \`modelSelection.options\` (e.g. \`{"effort": "high"}\` or \`{"reasoningEffort": "high"}\`). If the target level is absent, step \`xhigh\` up to \`max\` for risky work, else step down. Omit \`options\` when none is advertised.

## 6. Dispatch

Invoking \`/coordinate\` and approving the plan counts as the user asking for PR, question, and screenshot helper threads via \`t3_thread_launch\`.

Verify Coordinate settings gives an Implement playbook prompt; if turned off, stop and ask the user to enable it under **Settings -> Labs -> Worktree workflow** and pick \`/coordinate\` again. (Starting a message with \`/implement\` also expands to the latest prepared copy when enabled.)

Re-read \`orchestrator_capabilities\`, then launch approved PRs whose dependencies are ready (stacked PRs once the parent PR is open) up to agreed concurrency:

\`\`\`json
{
  "title": "P1: <title>",
  "message": "<brief>",
  "workspaceStrategy": { "type": "worktree", "baseRef": "origin/<base>", "startFromOrigin": true },
  "modelSelection": { "instanceId": "<id>", "model": "<model>", "options": { "effort": "<effort>" } },
  "clientRequestId": "<repo>-P1-<date>"
}
\`\`\`

Stacked PRs use \`baseRef: "origin/<parent-branch>"\` (\`startFromOrigin: true\` once pushed, else local base with \`false\`). Omit \`projectId\`, \`runtimeMode\`, \`interactionMode\`, \`branch\`, \`delegatedFrom\`, and unsupported \`modelSelection.options\`. Reuse \`clientRequestId\` on retry; use \`<repo>-P1-r2-<date>\` to resend.

Log dispatch best-effort via \`record_pr_outcome\` (section 11). Record thread ID, link, and provider/model, mark \`running\` and owing a report, start the liveness check if absent (\`references/liveness.md\`), and end your turn.

Brief template (start with the Implement playbook prompt from Coordinate settings, or \`/implement\`):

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
Screenshots: <if applicable: after checking rendered changes, write .shots-request/request.md in your worktree and send "P1 screenshots: <absolute path>" to the coordinator (check-only if nothing should change). Else: none.>

Coordinated run rules (override standalone Implement defaults):
- Open a DRAFT PR (\`--draft\` on \`gh pr create\` or \`draft: true\` on \`pull_request_create\`). Never mark ready or merge.
- Never use your user-question tool. Send questions to <this thread's ID> via \`t3_thread_send\` (\`mode: "queue"\`) prefixed \`P1 question:\`.
- On a declined command, send \`P1 need: <command> in <absolute dir>, because <reason>\`.
- Send no progress messages. When done or blocked, send one \`P1 report:\` with PR URL (or stop reason), head branch, head SHA, changes, review findings applied/rejected (with per-reviewer counts), and verification results.
- Record \`review\` (per round) and \`pr_outcome\` (\`opened\`, \`stopped\`, \`fix_round\`) best-effort via \`record_pr_outcome\` with \`repo: "<name>"\` and \`pr_key: "P1"\`; never record \`merged\`, \`dropped\`, or \`rate_limited\`.
- Authorized to start the Implement playbook's implementer and reviewer subagents.
\`\`\`

## 7. Messages, questions, needs, and helpers

Send with \`t3_thread_send\` (\`mode: "queue"\`). Inbound prefixes: \`P3 question:\`, \`P3 need:\`, \`P3 screenshots: <path>\`, \`P3 report:\`, \`Q-<key> answer:\`. Outbound: \`Answer:\`, \`Done:\`, \`Screenshots reply: <path>\`, \`Feedback, no screenshot run:\`, \`Fix round <n> for <URL>.\`, \`Send your report.\`, \`Coordinator moved: <ID>\`.

For detail on a running PR, call \`t3_thread_read\` (\`limit: 3\`) instead of messaging it, and report its words with timestamp. Ignore stale progress messages (\`P3 status:\`, "pushed", "round 2 done"), still handling any newly named open PR as PR opened.

- **Questions:** answer settled questions immediately (log in \`decisions.md\`; record new standing approvals). Otherwise (and on \`Q-<key> answer:\` or direct user answers) read \`references/question-threads.md\`.
- **Needs (\`P3 need:\`):** read \`references/need-requests.md\`.
- **Screenshots:** on \`P3 screenshots:\`, user feedback while shots are \`sent\` or more feedback is coming (\`held\`), cancelling \`sent\` shots on cancel/close/merge, or finding/starting/freeing the screenshot generator, read \`references/screenshots-helper.md\`. Keep one screenshot round per batch.

## 8. Reports, tracking, and cancelling

- **PR opened:** verify with \`gh pr view <url> --json state,isDraft,headRefName,baseRefName\`. Record \`headRefName\`, URL, and worktree path. Mark \`pr-open\`, call \`link_pull_request\` and \`watch_pull_request\`, and dispatch unblocked stacked PRs. If \`refs/heads/<prefix>/<headRefName>\` exists and \`refs/heads/<headRefName>\` is missing, run \`git -C <main> branch --track <headRefName> <prefix>/<headRefName>\` (never overwrite an existing branch with local commits; tell the user in one line).
- **Report:** accept only if sent after your last message and the row owes one. Clear \`Owes report\`. Mark \`pr-open\` if newly open. If the PR thread could not call \`record_pr_outcome\`, log \`review\` and \`pr_outcome\` (\`opened\`/\`stopped\`/\`fix_round\`) best-effort from the report. On a failing screenshot row caused by the PR, start a fix round (or undo ready and mark \`asking\` when escalating); else run the ready check. If stopped without a PR, mark \`asking\` and report why (retry alone once only on transient errors).
- **Cancelling:** after user approval, \`t3_thread_interrupt\` (\`stop: true\`), clear \`Owes report\`, cancel \`sent\` shots (\`references/screenshots-helper.md\`), mark \`dropped\`, settle thread, log \`dropped\`, and ask whether to close any open PR (keep row until answered).

Summarize each state change in one line and end with **Your next steps**.

## 9. Follow the PRs, fix rounds, and ready check

Watch each open PR with \`watch_pull_request\` (never poll). On a wake:

- **PR-caused failing check** (including preview deploys) or **non-branching conflict:** start a fix round (\`references/fix-rounds.md\`). Escalate unrelated failures or branching conflicts.
- **Human review comment:** wait for the user. **Bot comment:** ignore.
- **Closed without merging:** mark \`dropped\`, cancel \`sent\` shots (\`references/screenshots-helper.md\`), \`unlink_pull_request\`, settle thread, log \`dropped\`, notify user (ask about dependents before archiving).
- **Watch stopped** after repeated comment wakes: call \`watch_pull_request\` again.

**Merges:** mark \`merged\`, cancel \`sent\` shots (\`references/screenshots-helper.md\`), \`unwatch_pull_request\`, \`unlink_pull_request\`, settle thread, log \`merged\`, retarget stacked PRs (\`gh pr edit <n> -R <owner>/<repo> --base <target>\`, fix round on conflict), dispatch unblocked PRs, clear from \`Depends\`, move row to \`archive.md\`, and if its worktree remains, run \`~/.t3/bin/t3 worktree rm --merged <worktree path or branch>\` from \`<main>\` (never \`-f\`). Log removals in \`decisions.md\` and report skipped dirty trees.

**Ready check:** run after every report, shots message, and wake. Running shots do not hold a PR in draft. When the final report is in (or finished work is pushed with a non-held shots request), the description matches head, checks pass (or drafts run none), and no conflicts exist, run \`gh pr ready <n> -R <owner>/<repo>\` and mark \`ready\`. Failing checks or shots after \`ready\` trigger a fix round and \`--undo\` back to draft (mark \`fixing\`). Skip \`gh pr ready\` if the repo lacks drafts.

For fix rounds, gone PR threads/worktrees, or stale descriptions on gone threads, read \`references/fix-rounds.md\`. For liveness checks and scheduled checks, read \`references/liveness.md\`.

## 10. Status, merge order, cleanup, and stops

Answer status requests from the ledger and turn-start refresh as a table (read \`archive.md\` only on request), reading each \`running\` thread's last message. For merge order, put dependencies first, then run \`git -C <main> fetch origin\` and \`git -C <main> merge-tree --write-tree origin/<a> origin/<b>\` across open sibling pairs.

Clean merged worktrees on merge with \`~/.t3/bin/t3 worktree rm --merged\`. Batch \`~/.t3/bin/t3 worktree rm\` asks for dropped PRs into one question and append \`removed <date>\` to \`archive.md\`.

**Stops:** \`t3_thread_launch\`, \`gh\`, or \`git fetch\` fails after a retry (report output); a fix round finds the wrong branch or unexpected changes (stop and ask without cleaning up); ledger is missing or mismatches GitHub (rebuild and confirm via \`references/takeover-and-recovery.md\`).

## 11. Outcome logging (\`record_pr_outcome\`)

Question threads log nothing. Log best-effort (never stall on errors). Set \`repo\` to \`<name>\`. Coordinator logs \`dispatch\`, \`rate_limited\`, \`merged\`, and \`dropped\`; PR threads log \`review\`, \`opened\`, \`stopped\`, and \`fix_round\` (log from the report only if the PR thread could not).

- \`dispatch\`: \`{ "type": "dispatch", "repo", "pr_key", "pr_thread_id", "coordinator_provider", "chosen_provider", "chosen_model", "effort", "routing_reason", "headroom": { "<p>:<m>": { "left": 80, "window": "session" } } }\`
- \`review\`: \`{ "type": "review", "repo", "target", "diff_lines", "implementer_family", "reviewer_count", "mixed", "total_confirmed", "reviewers": [{ "lens", "provider", "model", "family", "effort", "proposed", "blocking", "worth_fixing", "rejected", "nits", "unique_confirmed", "fallback" }] }\`
- \`pr_outcome\`: \`{ "type": "pr_outcome", "event": "opened|fix_round|rate_limited|stopped|merged|dropped", "repo", "pr_key", "pr_thread_id", "pr_url", "provider", "model", "implementer_model", "effort", "fix_rounds", "review_blocking_applied", "review_worth_fixing_applied", "harness_fallbacks": [] }\`
`;
