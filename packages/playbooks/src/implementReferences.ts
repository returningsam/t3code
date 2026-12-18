import type { PlaybookReference } from "./shared.ts";
import { TERMINAL_INTRO } from "./shared.ts";
import {
  REVIEW_LAUNCH_T3,
  REVIEW_LAUNCH_TERMINAL,
  REVIEW_OUTCOME_LOGGING,
  REVIEW_RUN_BODY,
  REVIEW_SIZE_BODY,
  REVIEW_TRIAGE_CORE,
  REVIEW_UNDERSTAND_BODY,
} from "./reviewProcedure.ts";

const IMPLEMENT_T3_REF = `# Running in T3 Code

Follow the main playbook with T3 Code's tools. This file holds the parts that only apply here.

## Implementer (step 3)

Launch one implementer with \`delegate_task\` (\`routingRole\`, \`role: "implementation"\`, \`isolation: "shared"\`, short \`title\`, no \`target\`). If \`delegate_task\` rejects \`routingRole\` (e.g. every candidate at or below the hard floor, default 15%, or no eligible provider), never retry without \`routingRole\` or drop to an unrouted target; stop and ask the user, quoting the message. If \`delegate_task\` is missing, implement it yourself by the same instructions, note it in the report, and add \`"self_fallback"\` to \`harness_fallbacks\`.

End your turn after launching; completion wakes this thread. Do not poll or loop.

## Reviewers (step 4)

${REVIEW_LAUNCH_T3}

## Read when their trigger applies

- A coordinated run: \`references/coordinated.md\` holds the messages to the coordinator, draft PRs, and fix rounds.
- Logging with \`record_pr_outcome\`: \`references/outcome-logging.md\`.
- Sending the screenshot request to the generator thread: \`references/screenshots.md\`.
`;

const IMPLEMENT_TERMINAL_REF = `# Running outside T3 Code

${TERMINAL_INTRO}

## What does not apply

- Coordinated runs need T3 Code threads. If the message says \`Coordinated run for the <name> coordinator\`, say that it needs a T3 Code thread and stop.
- Skip \`link_issue\`, \`link_pull_request\`, and every \`record_pr_outcome\` step. Do not read \`references/coordinated.md\` or \`references/outcome-logging.md\`.

## Issues and pull requests

Use the forge's CLI. On GitHub pass \`-R <owner>/<repo>\` to every \`gh\` command: \`gh issue view <n> --comments -R <owner>/<repo>\` reads the issue, and step 6's \`git push origin HEAD:<branch>\` then \`gh pr create ... -R <owner>/<repo>\` opens the pull request.

## Heavy jobs

Run every heavy command as \`~/.t3/bin/t3 run --queue heavy -- <command>\`, and keep that bullet in the implementer's task.

## Implementer (step 3)

Launch the implementer as a subagent on this session's own provider, give it step 3's \`task\` unchanged, and wait for it to finish:

- **Claude Code.** Use the \`Agent\` tool with the general-purpose subagent, in the foreground.
- **Antigravity CLI.** Use \`invoke_subagent\` with the \`self\` type, then end your turn until it reports.
- **Another agent.** Use its own subagent tool. Without one, implement the task yourself by the same instructions and say so in the report.

The routing role picks no model here. Keep it for the report as the effort tier.

## Reviewers (step 4)

${REVIEW_LAUNCH_TERMINAL}

## Screenshots (step 5)

There is no generator thread to search for or launch. After drafting the request per section 1 of \`references/screenshots.md\`, send it to a peer session that runs the Screenshots playbook for this repository if one exists; otherwise put it in the report in a code block. Skip that file's follow-up section.
`;

const IMPLEMENT_PROJECT_BOARD_REF = `# Project board

## Claim before creating the worktree

Split \`projectBoard\` into \`<org>\` and \`<project>\`. Find the item with \`gh project item-list <project> --owner <org> --format json\` (raise \`--limit\` if needed), matching both \`content.repository\` and the issue number. Read the project ID via \`gh project view <project> --owner <org> --format json -q .id\` and status field/option IDs via \`gh project field-list <project> --owner <org> --format json\`, then run:

\`\`\`bash
gh project item-edit --id <item> --project-id <proj> \\
  --field-id <status-field> --single-select-option-id <in-progress>
\`\`\`

Save the item, project, and field IDs plus the item's original status for opening the PR and any stop report. If the issue is not on the board, no in-progress status exists, or the edit fails, note it for the report and carry on.

## Move after opening the PR

With an issue, \`projectBoard\`, and a GitHub remote, move the item to the awaiting-review status (\`Ready for review\`, \`In review\`, or similar) via \`gh project item-edit\` using the saved IDs. Report missing status or errors and carry on.
`;

const IMPLEMENT_REVIEW_REF = `# Review procedure

Run on this worktree with \`<path>\` set to \`<worktree path>\`, diff command \`git diff origin/<base>...HEAD\`, the restatement, the issue URL (if any), and the implementer's model family as \`implementerFamily\` on every \`mixedReview\` slot (omit if not \`anthropic\`, \`gemini\`, or \`openai\`).

Auto-apply is enabled: **apply all confirmed blocking and worth-fixing findings without asking**, skipping any interactive triage prompt or Open Artifact workbook. In a coordinated run, still ask the coordinator about any finding on the "Ask instead of deciding" list in \`references/coordinated.md\`. Treat a count from the linking message as pinned only for an explicit reviewer-count instruction (such as \`reviewers: 4\`), never an issue number like \`#4\`.

Verify the diff is non-empty before spawning reviewers.

## Understand the change first

${REVIEW_UNDERSTAND_BODY}

## Size the review

${REVIEW_SIZE_BODY}

## Independent reviews

${REVIEW_RUN_BODY}

## Triage and apply

${REVIEW_TRIAGE_CORE}

Apply every confirmed blocking and worth-fixing finding without asking; leave nits alone. Send wrong-cause findings back to an implementer (step 3 of the main playbook). Rerun verification through the heavy queue (\`cwd: "<worktree path>"\` on \`t3_heavy_run\`, or inside \`<worktree path>\`), then add one new commit (never amend, rebase, or reset). Keep \`review_blocking_applied\`, \`review_worth_fixing_applied\`, applied findings, and rejected findings with reasons. Log the review round once with \`record_pr_outcome\` (read \`references/outcome-logging.md\` when the tool is available).
`;

const IMPLEMENT_SCREENSHOTS_REF = `# Screenshots

Run after review findings are committed so after-shots match the final state. Never capture here, and never switch, pull, or start anything in \`<main>\`. Finish and verify all changes first, then draft one request for the whole batch.

## 1. Classify and draft (step 5)

Classify the whole PR against its base (rendered code means anything drawing web pages, components, or native screens, including styles and tokens). If the PR body already has \`### Screenshots\`, always send a normal request so the generator can update or remove the table:

- **No rendered code changed** (backend, CLI, docs, config): skip sending and follow-up; do not mention screenshots in the PR body or report.
- **Rendered code changed, nothing should look different** (refactor, rename, token move, UI dependency bump): draft \`/screenshots <PR URL> check-only\`. Never mention it in the PR body.
- **Visible change expected**: draft \`/screenshots <PR URL>\`.

Enumerate screens from the diff: one row per distinct visual change (one representative screen for repeated changes, naming the others), touched states or variants only when they differ, confirmation-only screens marked "check only", no test evidence as rows, and interaction steps for modals or form errors. Include:

- how to reach each screen (route, scenario or story, breakpoints, exact steps, and app inputs such as theme, feature flag, or signed-in role);
- each screen marked "changes" (describing only this PR's change and coordinates where known) or "check only";
- known noise and how to handle it (live timers, auto-advancing steps, enter animations);
- close-ups worth having (such as a small element on a large frame).

Leave SHAs out, or include them only as a cross-check. Send once the PR exists.

## 2. Send the request (step 6)

In coordinated runs, follow \`references/coordinated.md\` instead of sending directly.

Otherwise, if "Companion playbooks" at the end of the main playbook says the Screenshots playbook is turned off in Settings, do not launch or message a generator thread; put the request in a code block in the report and ask the user to enable it under Settings -> Labs -> Worktree workflow.

Otherwise target the exact title \`Screenshot generator: <repo>\`:

- Call \`t3_thread_search\` for \`Screenshot generator: <repo>\`, skipping archived threads and matching that exact title. Send via \`t3_thread_send\` (\`mode: "queue"\`), keeping its link and \`runId\` for follow-up.
- If none exists, search once more, then call \`t3_thread_launch\` with \`title: "Screenshot generator: <repo>"\`, omitting \`projectId\` and \`workspaceStrategy\`, and the request as \`message\`. Pick \`modelSelection\` from \`orchestrator_capabilities\` (\`routingRole: "shots"\`), omitting it on first-time setup when neither \`<container>/worktrees/shots-runner\` nor \`<container>/.t3-shots/\` exists.
- Without \`t3_thread_search\`, message a matching peer agent or include the request in the report.

A failed send does not fail the run; note it in the report.

## 3. Follow-up (after step 7)

Run only when step 6 sent a request directly (skip in coordinated runs). The generator's reply is the last message of the turn your request started (it sends no separate message). Wait via \`t3_thread_wait\`, then read that last message with \`t3_thread_read\`. On timeout with \`next\`, follow it and end your turn; never poll.

Check the reply against the diff. If a screen missed an expected change or showed an unexplained diff (including on \`check-only\`), resend a corrected request if the request was wrong, or tell the user without fixing code unasked if the code is wrong. If a normal request yields no rows, re-check the diff and resend (or \`check-only\` if nothing changed). Post a brief follow-up with table status, unverified rows, layout defects, or uncaptured rows (one line for a clean \`check-only\` pass). After later commits touching rendered code, send one new request for the whole verified batch.
`;

const IMPLEMENT_OUTCOME_LOGGING_REF = `# Outcome logging

Calls to \`record_pr_outcome\` are best-effort; if absent, disabled, or failing, carry on without stalling. Set \`repo\` to \`wt.name\` from legacy \`<container>/.wt\` if present, else the container or repository folder basename (e.g. \`"t3code"\`). Omit unknown fields instead of inventing values.

## \`review\`

Log once per completed review round, after step 4 triage finishes.

${REVIEW_OUTCOME_LOGGING}

## \`pr_outcome\`

Log in step 7, on any stop without a PR, and once after each completed fix round. Pass \`type: "pr_outcome"\` with \`event\` set to \`"opened"\`, \`"stopped"\`, or \`"fix_round"\`, plus:

- \`repo\`, \`pr_key\` (coordinated runs only; omit otherwise), \`pr_thread_id\` (optional), \`pr_url\` (full URL for \`"opened"\` and \`"fix_round"\`; omit on \`"stopped"\`);
- \`provider\` (implementer's \`providerInstanceId\` when delegated to another provider, else this thread's), \`model\` (this thread's model), \`implementer_model\` (actual model that implemented the change), \`effort\` (implementer tier, e.g. \`medium\`, \`high\`, \`xhigh\`);
- \`fix_rounds\` (\`0\` on \`"opened"\` and \`"stopped"\`, then \`1\`, \`2\`, ...), \`review_blocking_applied\`, \`review_worth_fixing_applied\`;
- \`harness_fallbacks\` (\`[]\` when none; add \`"self_fallback"\` when \`delegate_task\` was missing and you implemented directly; keep reviewer fallbacks like \`"single_family"\` on \`review.reviewers[].fallback\`).

Never log \`"merged"\`, \`"dropped"\`, or \`"rate_limited"\`; the coordinator records those.
`;

const IMPLEMENT_COORDINATED_REF = `# Coordinated runs

Applies when the linking message contains \`Coordinated run for the <name> coordinator\`. The coordinator speaks for the user: wherever the playbook asks or tells the user, ask or tell the coordinator. Talk only to the coordinator, never another PR or helper thread. The brief settles restatement, scope, starting point, PR base, and container folder; do not re-ask about them. Use the brief's PR base everywhere (including implementer brief and review diff command).

If the brief says \`for one fix round only\`, skip steps 1-7 of the main playbook, confirm the branch with \`git status -sb\`, and run **Fix rounds** below while still following the rest of these coordinated-run rules, ending with \`report:\`.

## Messages

Never use an interactive user-question tool (\`AskUserQuestion\`, \`ask_question\`, or equivalent). Send every message to the coordinator thread ID via \`t3_thread_send\` (\`mode: "queue"\`), starting with your key (e.g. \`P3\`) and kind:

- \`P3 question:\` for anything needing a decision. End your turn after sending.
- \`P3 screenshots: <request path>\` to request a screenshot run. End your turn after sending.
- \`P3 need: <exact command> in <absolute dir>, because <reason>\` for a declined command. Keep working on independent work.
- \`P3 report:\` at the end of the first run, after each fix round, or on \`Send your report.\` Also make it your turn's final message.

Send nothing else (no announcements for PR opened, push landed, or step finished).

Inbound prefixes: \`Answer:\`, \`Done:\`, \`Screenshots reply:\`, \`Feedback, no screenshot run:\`, \`Fix round <n>\`. On \`Coordinator moved: <thread ID>\`, send all later messages to that ID and continue; if waiting on \`Answer:\`, \`Done:\`, or \`Screenshots reply:\`, keep waiting without resending. If \`t3_thread_send\` fails, put the message in your final message of the turn. If a user-question tool notes the real answer will follow as a message, end your turn and wait.

## Declined actions

On Antigravity CLI, check \`permissions.allow\` in \`~/.gemini/antigravity-cli/settings.json\` early and prefer allowed commands (if missing or declined, continue). When T3 Code declines an action and tells you to continue without it, never retry or work around it with a rephrased command, wrapper script, or substitute tool. Exception: a full test, build, typecheck, or lint run declined for skipping the heavy queue; rerun it as the message says (naming the \`t3\` launcher by full path). Send \`need:\`, continue independent work, and end your turn when blocked. Replies start with \`Done:\` (exit status and output) or \`Answer:\` (why not run or what to do instead). Never send your report while a \`need:\` is unanswered. Forward declined commands reported by your implementer or reviewers the same way.

## Ask instead of deciding

Unless the brief settles it, send \`question:\` and wait for \`Answer:\` before:

- growing or narrowing scope, including unrelated fixes noticed along the way;
- taking another approach or a second reading of the issue;
- using another branch or base, stacking, or reusing a branch;
- resolving a conflict by choosing one side's behavior, or editing code outside PR scope;
- deciding unspecified user-visible behavior, copy, or design;
- touching schemas, contracts, migrations, persistence formats, auth, public APIs, dependencies, CI, build or release config, or telemetry;
- taking any forge action beyond this playbook's authorization.

Ask even when small. Apply confirmed review findings per \`references/review.md\`, except any on this list; ask about those instead.

## Worktree setup

T3 Code already created this worktree from the brief's starting point and named its branch; do not run \`worktree new\`. If \`HEAD\` is not at the starting point, move it once before your first commit while clean and with no own commits (\`git reflog show --format=%gs HEAD | grep -q '^commit'\` finds none): \`git fetch origin && git reset --hard <start-from>\`. On a locked ref, retry (T3 Code is still renaming the branch). Install dependencies if missing or if the lockfile differs from what is installed.

## Screenshots

Never contact the screenshot generator directly; skip its link and the follow-up in \`references/screenshots.md\`. Once the PR is open and step 5 applies (after drafting per \`references/screenshots.md\`), write \`.shots-request/request.md\` inside this worktree (with \`.shots-request/.gitignore\` containing \`*\`) and send \`P<n> screenshots: <absolute path>\`. \`Screenshots reply:\` gives the reply path or why none exists. Resend corrected requests when the generator asks or the request was wrong; report code defects.

\`Feedback, no screenshot run:\` authorizes commits, one push, and one body edit like a fix round: apply it, verify via heavy queue, push, check tracking, update the body, rewrite the request, and resend.

## Opening the PR

Follow step 6's branch rename and tracking-branch rules, using the brief's branch prefix if given (else \`worktreeBranchPrefix\` in \`<container>/t3.json\`, default \`wt\`). Push outside the heavy queue with \`git push origin HEAD:<branch>\` (omitting \`<prefix>/\`). Check the local tracking branch in \`<container>/main\` before opening and after every later push.

Open as a draft against the brief's PR base: in a container layout, run \`gh pr create --draft --head <branch> --base <base> --assignee @me -R <owner>/<repo>\` (or forge equivalent) and call \`link_pull_request\`; otherwise use \`pull_request_create\` with \`draft: true\` (or \`gh pr create --draft --assignee @me\`) and, on GitHub after \`pull_request_create\`, run \`gh pr edit <url> -R <owner>/<repo> --add-assignee @me\`. If the forge rejects drafts, open without \`--draft\` and say so in your report. Never call \`watch_pull_request\` or mark the PR ready, on the first run or a fix round.

## Report last line

Send \`P<n> report:\` after any screenshot exchange ends. Its last line, and the last line of your final message, must be:

\`PR <full URL>, head <SHA>, branch <prefix>/<branch>, checks and reviews <state>\`

Or \`Stopped: <reason>\` when there is no PR.

## Fix rounds

A message starting with \`Fix round\` authorizes its own commits, one push, and one description edit. Do only what the message lists; add new commits only (never amend, rebase, or reset). For a conflict, run \`git fetch origin\` and merge \`origin/<base>\`. Verify via the heavy queue, push outside it with \`git push origin HEAD:<branch>\`, and check the local tracking branch in \`<container>/main\`. If what the PR does changed, read \`gh pr view <n> -R <owner>/<repo> --json body -q .body\`, edit only affected bullets while keeping \`### Screenshots\` and \`Closes\`/\`Refs\` intact, and write back with \`gh pr edit <n> -R <owner>/<repo> --body\`. If the fix touches rendered code, read \`references/screenshots.md\` (and follow **Screenshots** above) and send one new \`screenshots:\` message for the whole round after the body edit. Log \`fix_round\` via \`record_pr_outcome\` (read \`references/outcome-logging.md\`, including updated \`fix_rounds\`, \`pr_url\`, \`provider\`, \`model\`, \`implementer_model\`, \`effort\`), then send \`P<n> report:\` ending with the same last line.
`;

export const IMPLEMENT_REFERENCES: readonly PlaybookReference[] = [
  { fileName: "coordinated.md", text: IMPLEMENT_COORDINATED_REF },
  { fileName: "outcome-logging.md", text: IMPLEMENT_OUTCOME_LOGGING_REF },
  { fileName: "project-board.md", text: IMPLEMENT_PROJECT_BOARD_REF },
  { fileName: "review.md", text: IMPLEMENT_REVIEW_REF },
  { fileName: "screenshots.md", text: IMPLEMENT_SCREENSHOTS_REF },
  { fileName: "t3.md", text: IMPLEMENT_T3_REF },
  { fileName: "terminal.md", text: IMPLEMENT_TERMINAL_REF },
];
