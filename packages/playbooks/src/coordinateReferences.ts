import type { PlaybookReference } from "./shared.ts";

const COORDINATE_QUOTA_FALLBACK_REF = `# Fallback quota selection

Use when \`orchestrator_capabilities\` omits \`routing\` or when comparing pools directly. Read active applicable windows from \`provider.usage.windows[]\` (\`resetsAt\` absent or future, \`modelIds\` matches \`model\` when present; ignore mismatched \`claudeAgent\` model-scoped weekly windows). Compute \`headroom = min(window.leftPercent)\` and apply in order:

1. **Hard floor (\`<= 15%\`).** Exclude the candidate. If all eligible pools are \`<= 15%\`, pause and ask the user for PR threads; for question threads, ask inline in plain text.
2. **Mixed or missing usage.** If none reports \`usage\`, stay on your provider (\`no_usage_data\`). Prefer known headroom \`>= 30%\` over unknown; fall back to unknown only when all known pools are \`<= 15%\`.
3. **\`antigravityCli\` pool fallback.** Below \`30%\`, pick the highest-headroom other independent top-tier pool \`>= 30%\` (\`pool_fallback\`) before leaving \`antigravityCli\`.
4. **Sticky default vs. 25-point gap.** Keep your provider while \`headroom >= 30%\` and no rival leads by at least 25 points (\`default\`); otherwise pick highest headroom (\`headroom_gap\` or \`hard_floor\`).
5. **Short-window tie-breaker.** Among non-default ties within 15 points and both \`>= 30%\`, prefer shorter \`windowDurationMins\` (\`short_window_tie\`).
`;

const COORDINATE_QUESTION_THREADS_REF = `# Question threads

Your user-question tool holds your turn open and blocks incoming wakes. Use it only when nothing else can arrive (all rows \`planned\`/\`approved\`/\`merged\`/\`dropped\` with no open PR, no \`sent\` helper request, no open question thread) or when confirming a rebuilt ledger.

Otherwise batch one PR's (or plan's) open decisions (up to 4) into one question thread via \`t3_thread_launch\`, routed with \`routingRole: "question"\`. If all eligible pools are \`<= 15%\`, ask inline as plain text (never your user-question tool), mark \`asked here\` in Waiting on the user, and mark any blocked PR \`asking\`.

- Key: \`P3-<slug>\` or \`plan-v1\`.
- Title: \`Question: <name> P3 <topic>\` (or \`Question: <name> plan\`).
- Omit \`workspaceStrategy\`, \`projectId\`, and modes.
- \`clientRequestId\`: \`"<repo>-Q-<key>-<date>"\` (append \`-2\` on relaunch).

Brief:

\`\`\`text
Ask the user these questions for the <name> coordinator. Coordinator thread: <this thread's ID>.
Key: <key>.
Context: <PR title/URL, issues, what this unblocks, or plan table and concurrency.>

1. <question> Options: <A>, <B>. The coordinator recommends <A>, because <reason>.

Ask all in one call to your user-question tool. Stay read-only (you may read files and run \`gh issue view\`/\`gh pr view\`, never edit, commit, push, write to GitHub, or message anyone else). Answer user follow-ups, then re-ask every still-open question with your user-question tool. Once all are answered, send one \`t3_thread_send\` (\`mode: "queue"\`) starting with \`Q-<key> answer:\` listing each question, answer, and conditions, and repeat it as your final message.
\`\`\`

Record the question thread in Waiting on the user, mark any requesting PR \`asking\`, start the liveness check if absent (\`references/liveness.md\`), and end your turn.

- **On \`Q-<key> answer:\`** (ignore if no longer listed): act on it (forward via \`Answer:\` and return to \`fixing\`/\`running\`; mark approved rows and dispatch; revise plan and launch a new plan thread; apply resend/fix-round/close/removal choice), log in \`decisions.md\` as \`user (via question thread)\`, remove from Waiting on the user, and settle the thread.
- **Direct user answer here:** log as \`user\`, interrupt (\`stop: true\`), and settle the question thread.
- **Moot questions:** stop and settle when superseded or when the PR is \`merged\`/\`dropped\` (keep questions about the row itself, like closing its PR).
`;

const COORDINATE_NEED_REQUESTS_REF = `# Need requests

On \`P3 need: <command> in <dir>, because <reason>\`, run safe commands verbatim in the absolute \`<dir>\`. Wrap heavy commands (full tests, typecheck, lint, build, install; never \`git push\`) in \`t3_heavy_run\` (or \`~/.t3/bin/t3 run --queue heavy -- <command>\` when missing or refused) in the background, and end your turn until it exits. Reply \`Done:\` with exit status first and trimmed relevant output.

- **Safe:** \`<dir>\` is inside the row's ledger worktree; reads, tests, checks, or builds without printing secrets; restoring dependencies from the lockfile; commits on the row's worktree branch; pushing it to \`headRefName\`; \`gh pr create --draft\`.
- **Unsafe** (everything else: force-push, other branch, merge, writes to \`<main>\` or another worktree, deletes outside worktree, manifest/lockfile edits, network scripts, unauthorized external calls, unknown commands): reply \`Answer:\` declining with an alternative.

User decisions go through a question thread naming key, command, and directory. Never alter the command or edit worktree files by hand. Log every need in \`decisions.md\`.
`;

const COORDINATE_SCREENSHOTS_HELPER_REF = `# Helper sessions (screenshot generator)

One per repository, titled \`Screenshot generator: <name>\`; PR threads never contact it directly. Find via \`t3_thread_search\` (skip archived; retry once if none). To start one, verify Coordinate settings provides the Screenshots playbook prompt (if off, tell the user and do not launch), then call \`t3_thread_launch\` with that title, no \`workspaceStrategy\`, \`modelSelection\` for \`shots\`, and the Screenshots playbook prompt (or \`/screenshots\`, which expands on send when enabled) followed by the first request. It attaches its table without asking.

Send requests with \`t3_thread_send\` (\`mode: "queue"\`), wait with \`t3_thread_wait\` (on timeout with \`next\`, follow it and end your turn), and read replies with \`t3_thread_read\`. When idle, ask it to stop its dev servers (\`~/.t3/bin/t3 screenshots down\`) and keep the thread open until the user stops it.

- **On \`P3 screenshots: <path>\`** (default \`.shots-request/request.md\` in the worktree): handle PR opened first if unrecorded. Forward contents to the generator, mark \`Shots\` \`sent\`, run the ready check, and write the ledger before waiting so the PR can become \`ready\` while captures run. Save the text reply to \`<container>/.coordinator/shots/<branch>-reply.md\` (\`/\` replaced with \`-\`), clear \`sent\`, and send \`Screenshots reply: <path>\`. Never open PNGs here; link the PR's Screenshots table.
- **Feedback while open:** cancel any queued generator run via \`t3_queue\` (\`action: "cancel"\`; ignore reply if already started), clear \`sent\`, send \`Feedback, no screenshot run:\`, mark \`fixing\` and owing a report, and run \`gh pr ready <n> -R <owner>/<repo> --undo\` if \`ready\`.
- **More feedback coming:** cancel queued runs, mark \`held\`, undo ready to \`pr-open\`, and state above next steps that shots wait until the user confirms feedback is complete.
- **On \`merged\` or \`dropped\`:** cancel queued runs, clear \`sent\`, and free resources if no other row waits.
`;

const COORDINATE_FIX_ROUNDS_REF = `# Fix rounds and thread recovery

Send fix rounds to the PR's own thread via \`t3_thread_send\` (\`mode: "queue"\`) to preserve caching. Cancel any queued \`sent\` shots request (\`references/screenshots-helper.md\`) and clear \`sent\`. Mark \`fixing\` and owing a report, start the liveness check if absent (\`references/liveness.md\`), and run \`gh pr ready <n> -R <owner>/<repo> --undo\` if \`ready\`. On a \`ready\` row idle with \`sent\` shots, start right away; while actively working, note wakes and recheck after the report (undo ready to \`pr-open\` immediately if a \`ready\` PR fails mid-turn).

\`\`\`text
Fix round <n> for <PR URL>.

<failing check and relevant log lines, failing screenshot row, or conflicting files>

Fix only this, following the Implement playbook and your coordinated run rules. Add a new commit (never amend, rebase, or force-push) and push. If this touches rendered code, send one screenshots message for the batch. Ask before any branching decision or out-of-scope edit, and end with \`P<key> report:\`.
\`\`\`

After using Coordinate settings' max automatic fix rounds, ask before another (when 0, ask before the first).

- **PR thread gone:** launch a replacement on the same starting provider/instance (switch only after a usage-limit failure) with \`workspaceStrategy: { "type": "existing_worktree", "worktreePath": "<path>" }\` and a new \`clientRequestId\`. If the worktree is gone too, recreate it with \`~/.t3/bin/t3 worktree new <branch>\` (or \`--base origin/<branch>\`) from \`<main>\`. Start the replacement brief with the Implement playbook prompt, "Run the Implement playbook for one fix round only. Coordinated run for the <name> coordinator.", key, coordinator thread ID, container path, PR base, and fix-round message.
- **Only the description is stale and thread is gone:** edit only the affected bullets with \`gh pr view <n> -R <owner>/<repo> --json body -q .body\` and \`gh pr edit --body\`, keeping \`### Screenshots\` and \`Closes\`/\`Refs\` intact.
`;

const COORDINATE_LIVENESS_REF = `# Liveness check and scheduled check

At turn start, read each PR thread owing a report with \`t3_thread_read\` (\`limit: 1\`), skipping rows \`asking\` with an open user question, rows with \`held\`/\`sent\` shots, or whose message arrived this turn:

- **Missing, archived, or error:** clear \`Owes report\`, mark \`asking\`, offer resend or replacement.
- **\`pendingRequestCount > 0\`:** call \`t3_pending_request\` \`list\`, then \`read\` each. Answer all in one \`respond\`, keying \`answers\` by each question's exact \`id\` from \`read\` (often the full text, not \`header\`). For user-needed questions, say the answer will follow and open a question thread. Remind the thread to message you.
- **\`running\`, \`starting\`, \`queued\`, or \`preparing\`:** leave it.
- **\`idle\` or \`completed\`:** read recent messages and handle any report, question, need, or shots message. Leave alone if you already replied or are running its need command. Else send \`Send your report.\` and note it; if still silent next check, clear \`Owes report\` and mark \`asking\`.
- **\`failed\`, \`interrupted\`, or \`cancelled\`:** clear \`Owes report\`, mark \`asking\`, report status, offer resend. On usage limit, log \`rate_limited\` and suggest the highest-headroom alternate provider.

Next, read each question thread in Waiting on the user (\`limit: 1\`), skipping \`asked here\`: leave active or pending ones; read recent messages of \`idle\`/\`completed\` and handle any answer, else relaunch; relaunch missing, archived, or failed ones. On relaunch, interrupt (\`stop: true\`) and settle the old thread, routing with \`question\` excluding any rate-limited provider. If none is eligible or already \`relaunched\`, ask inline in plain text, mark \`asked here\`, and list "Answer P3's question above". Else launch, update Waiting on the user, mark \`relaunched\`, and log in \`decisions.md\`.

Finally, for each \`sent\` screenshot request, read the generator thread and relay any finished reply.

## Scheduled check

While any row owes a report or Waiting on the user has a question thread, keep one task via \`schedule_task\`:

- \`title: "Liveness check: <name>"\`
- \`schedule: { "type": "interval", "everyMs": 1200000 }\`
- \`bindToCurrentThread: true\`
- \`prompt\`: "Coordinator liveness check: read the ledger and run the liveness check. If no row owes a report and no question thread is open, delete this scheduled task."

Store \`scheduledTaskId\` and last-run time in the ledger header. After compaction or restart, check \`list_scheduled_tasks\` for that title and delete duplicates. When idle or stopped, call \`delete_scheduled_task\` (\`scheduledTaskId\`) and remove the header line. Idle scheduled-check turns end with empty text or one line and no next steps. Skip if the last check ran less than 20 minutes ago.
`;

const COORDINATE_TAKEOVER_REF = `# Takeover, migration, and recovery

## Takeover

When taking over from \`Coordinator (retired)\` and \`<container>/.coordinator/handoff.md\` exists:

1. Read \`handoff.md\`, then \`ledger.md\`. Run legacy migration below, then the turn-start routine (leave question threads to step 5).
2. Call \`link_pull_requests\` and \`watch_pull_request\` for open PRs, run ready checks, handle failing checks/conflicts, and start the liveness check if needed.
3. Send every live PR thread \`Coordinator moved: <this thread's ID>\` plus "Send questions, needs, screenshots, and reports to <this thread's ID> with \`t3_thread_send\`, never your user-question tool."
4. Copy open question details into Waiting on the user, log takeover in \`decisions.md\`, and delete \`handoff.md\`.
5. Keep live question threads (never send them \`Coordinator moved:\` while awaiting input; the retired coordinator forwards their answers). Launch replacements for gone threads; re-ask \`asked here\` entries as plain text.

## Legacy migration

Move any old Decisions section or \`merged\`/\`dropped\` rows out of \`ledger.md\` into \`decisions.md\` or \`archive.md\` (dating undated rows today) using shell commands without reading the whole archive.

## Rebuild missing or mismatched ledger

Migrate legacy rows first. Rebuild \`ledger.md\` with open PRs only from \`gh pr list -R <owner>/<repo> --state open --author @me --limit 100 --json number,title,url,isDraft,headRefName,baseRefName\` and open PR threads (drafts \`pr-open\`, else \`ready\`). Read recent messages of open PR threads and the screenshot generator to preserve \`Owes report\` and \`sent\` shots. Search \`Question: <name>\` (skipping archived/settled) to restore Waiting on the user. Deduplicate \`Liveness check: <name>\` in \`list_scheduled_tasks\`. Never rebuild \`decisions.md\`. Confirm the rebuilt ledger with your own user-question tool.
`;

const COORDINATE_TERMINAL_REF = `# Outside T3 Code

The Coordinate playbook runs every pull request in its own T3 Code thread, so it cannot run in this session. Tell the user to start \`/coordinate\` in a T3 Code thread, and stop. Do not launch subagents or a workflow in its place.
`;

export const COORDINATE_REFERENCES: readonly PlaybookReference[] = [
  { fileName: "fix-rounds.md", text: COORDINATE_FIX_ROUNDS_REF },
  { fileName: "liveness.md", text: COORDINATE_LIVENESS_REF },
  { fileName: "need-requests.md", text: COORDINATE_NEED_REQUESTS_REF },
  { fileName: "question-threads.md", text: COORDINATE_QUESTION_THREADS_REF },
  { fileName: "quota-fallback.md", text: COORDINATE_QUOTA_FALLBACK_REF },
  { fileName: "screenshots-helper.md", text: COORDINATE_SCREENSHOTS_HELPER_REF },
  { fileName: "takeover-and-recovery.md", text: COORDINATE_TAKEOVER_REF },
  { fileName: "terminal.md", text: COORDINATE_TERMINAL_REF },
];
