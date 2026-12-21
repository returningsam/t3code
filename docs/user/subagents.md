# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi                                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).

## Routing roles

An agent can delegate by role instead of naming a model. T3 Code then picks the provider, model, and reasoning effort for the child from that role's list. Turn on **Settings → Labs → Worktree workflow tools** to use roles and edit their lists under **Agent routing** there. While it's off, agents' roles are ignored and delegation works as before.

| Role                   | Use it for                                 |
| ---------------------- | ------------------------------------------ |
| `implementer-medium`   | Routine implementation                     |
| `implementer-high`     | Harder implementation                      |
| `implementer-xhigh`    | The hardest implementation                 |
| `reviewer-core`        | General code review                        |
| `reviewer-risk`        | Review of risky changes                    |
| `reviewer-conventions` | Checking a change against repo conventions |
| `shots`                | Capturing screenshots                      |
| `question`             | Answering a question about the code        |

- Each role lists models in order of preference. Delegated `implementer-*` roles and non-mixed `reviewer-core` stay on the parent thread's provider, falling back only across that provider's own pools (including the parent's model at `medium` effort when `hydrogen-l-tf` drops below 30% on Antigravity) and stopping at the hard floor. `question`, `reviewer-risk`, mixed-family review slots, and new-thread `implementer-*` capability lookups route across providers; `reviewer-conventions` and `shots` always try their list in order.
- The usage floors under the role lists set when routing switches pools or providers and when it stops and asks you instead of running below the hard floor (15% by default).
- Mixed-family review slots (`mixedReview` on `reviewer-core` or `reviewer-risk`) pick top-tier models from the `reviewer-risk` list (`high` effort for `reviewer-core`, `xhigh` for `reviewer-risk`), rotating across distinct model families and staying on top tier when only one family is available.
- When the agent names a provider or model itself, its choice wins over the role.
- Routing looks at usage only while [agents can see usage limits](./usage.md#agent-visible-usage-limits). Otherwise it stays on the parent thread's provider when the role lists it, and takes the role's first choice when it doesn't.
- Roles route only on the machine the parent thread runs on. To delegate to a linked machine, the agent names the provider and model.

## Implement a change

Implement is a skill built into T3 Code. It takes an issue or a change you describe to an open pull request. The agent makes the change in an isolated worktree, runs independent reviews as subagents, and applies the findings it confirms. Then it pushes the branch and opens the pull request. It never merges.

Start it in a new thread that runs in a worktree, or in the project's `main/` checkout or container folder when the container layout is enabled. Pick **Implement** from the `/` or `$` menu in the composer. It adds a line that links the playbook. Describe the change or paste an issue link after it, then send. When started in `main/` or the container folder, the agent creates a worktree with `t3 worktree new` instead of editing `main/`; it stops if the container layout is off or the `t3` CLI is unavailable.

Implement needs **Settings → Labs → Worktree workflow tools** turned on. Its settings sit under that switch, for each machine:

- **Offer Implement** adds it to the composer menus. It is on by default. When Implement is missing from the menus, check this setting and the Labs switch on the thread's machine.
- **Reviewers** sets the reviewer slots shared by Implement and Review, from one to five. Both playbooks size the review from one to five by risk, apply these slots in order (running any additional reviewers automatically), and mix top-tier model families on three or more reviewers or risk-flag changes. To pin a slot, pick a provider and model for it.
- **Playbook** holds the instructions the agent follows. Your edited copy is saved in the machine's T3 Code settings, never in the repository. Reset it to go back to the built-in text.

## Review a change

Review is a skill built into T3 Code, offered as `/herd-review` and `$herd-review` so it does not collide with providers' built-in `/review` command. It sizes a branch diff or pull request by risk, runs one to five independent read-only reviewers as subagents, and triages their findings against the code (in an Open Artifact Sheets workbook when `open-artifact` is installed, otherwise in chat). It asks before editing anything, and never commits, pushes, or posts to GitHub without your confirmation in the thread.

Pick `/herd-review` from the `/` menu or `$herd-review` from the `$` menu in the composer. It adds a line that links the playbook. Send it as-is to review the current branch against its base, or follow it with a pull request reference, a worktree path, or a reviewer count from one to five.

Review needs **Settings → Labs → Worktree workflow tools** turned on. Its settings sit under that switch, right after Implement:

- **Offer `/herd-review`** adds it to the composer menus. It is on by default.
- **Playbook** holds the instructions Review follows, with the shared **Reviewers** slots above added at the end. Your edited copy is saved in the machine's T3 Code settings, never in the repository. Reset it to go back to the built-in text.

## Capture pull request screenshots

Screenshots is a skill built into T3 Code, offered as `/screenshots` and `$screenshots`. The thread it runs in becomes the repository's screenshot generator, titled `Screenshot generator: <repo>`, and other threads send it requests as `/screenshots <pull request URL>`. For each request it captures before and after screenshots on a detached `shots-runner` worktree using `t3 screenshots`, diffs the pairs into contact sheets, and adds a `### Screenshots` table to the pull request body without asking. A request ending in `check-only` gets the capture and diff but leaves the pull request alone.

On its first run it works out the dev server commands, ports, and screens and writes them to `<container>/t3.json`, outside the repository and never in committed files. It also moves screenshot caches from older `.wt-shots` folders into `<container>/.t3-shots/`. To move them yourself, run `t3 screenshots setup` from the repository.

Its dev servers keep running between captures and restart only when a lockfile or their settings change, so they need to rebuild when files change. For a server that doesn't, such as a production preview, set `restartOnCommit` in its settings.

Pick `/screenshots` from the `/` menu or `$screenshots` from the `$` menu in the composer. It adds a line that links the playbook. Name the pull request and the screens or states to capture, then send.

Screenshots needs **Settings → Labs → Worktree workflow tools** turned on. Its settings sit under that switch, right after Review:

- **Offer `/screenshots`** adds it to the composer menus. It is on by default.
- **Prune screenshot cache** removes expired temporary runs and cached before sets no open pull request uses after the configured number of days (3 days by default). Turn it off to keep all cached folders.
- **Playbook** holds the instructions Screenshots follows. Your edited copy is saved in the machine's T3 Code settings, never in the repository. Reset it to go back to the built-in text.

## Coordinate pull requests

Coordinate is a skill built into T3 Code, offered as `/coordinate` and `$coordinate`. It turns issues, lists of changes, or a goal into a plan of pull requests in the current chat thread, waits for your approval, launches each pull request in its own worktree thread with the Implement playbook, handles questions and fix rounds, and follows pull requests until merge. Its ledger and decisions log live in `<container>/.coordinator/`, outside the repository.

Pick `/coordinate` from the `/` menu or `$coordinate` from the `$` menu in the composer. It adds a line that links the playbook. Describe the issues or changes after it, then send.

With **Settings → Labs → Worktree workflow tools** on, threads that agents start on Antigravity CLI run on an instance whose **Auto mode escalations** is **Deny and continue**, so a declined command goes back to the agent instead of waiting for you. Add a second Antigravity CLI instance with that setting to use this. When an agent starts a thread, switches a thread's provider, or sends a subagent to an instance set to **Ask me**, and a **Deny and continue** instance offers the same model, T3 Code uses the **Deny and continue** instance and tells the agent which one it used. This covers pull request threads, question threads, the screenshot generator, and a coordinator that switches its own thread. A subagent that stays on its parent's instance keeps it, and so does a model change on the instance a thread already runs on. T3 Code never moves an instance you pick in the app, so to approve a thread's commands yourself, switch it to the **Ask me** instance there.

Coordinate needs **Settings → Labs → Worktree workflow tools** turned on (it does not need the separate Workflows switch). Its settings sit under that switch, right after Screenshots:

- **Offer `/coordinate`** adds it to the composer menus. It is on by default.
- **Default concurrency** sets how many pull request threads run at once (3 by default).
- **Max automatic fix rounds** sets how many automatic fix rounds Coordinate sends a pull request thread before asking you (2 by default; 0 asks before the first round).
- **Playbook** holds the instructions Coordinate follows, with the concurrency limit, fix-round limit, and prepared links to the enabled Implement and Screenshots playbooks added at the end. Your edited copy is saved in the machine's T3 Code settings, never in the repository. Reset it to go back to the built-in text.

## Clean up worktrees

Clean is a skill built into T3 Code, offered as `/clean` and `$clean`. It works in the current chat thread, started from the repository's container folder, its `main/` checkout, or any of its worktrees. It fetches, runs `t3 worktree gc --dry-run`, and sorts the repository's worktrees into four groups: merged, safe to remove, needs a decision (uncommitted changes, unpushed commits, a closed pull request, or commits after a merge), and keep (an open pull request or activity in the last 3 days).

It shows each worktree's pull request link and any process still using it, removes the merged ones, then asks which of the others to remove. It drops uncommitted or unpushed work only from worktrees you pick knowing what they hold. Older worktrees under `.claude/worktrees/` show up under needs a decision, so you can remove them too.

Pick `/clean` from the `/` menu or `$clean` from the `$` menu in the composer. It adds a line that links the playbook. Send it as-is.

Clean needs **Settings → Labs → Worktree workflow tools** turned on. Its settings sit under that switch, right after Coordinate:

- **Offer `/clean`** adds it to the composer menus. It is on by default.
- **Playbook** holds the instructions Clean follows. Your edited copy is saved in the machine's T3 Code settings, never in the repository. Reset it to go back to the built-in text.

## Run the playbooks from a terminal

Most of the playbooks can also run in a plain `claude` or `agy` terminal session, outside T3 Code. Under **Settings → Labs → Worktree workflow tools**, **Playbook skills** has an **Install** button for each machine. It writes every playbook that is turned on as a skill for Claude Code, in `~/.claude/skills/<name>/`, and for Antigravity, in `~/.gemini/config/skills/<name>/`, on that machine. Claude Code also gets three reviewer agents in `~/.claude/agents/`, which cannot edit files. After that, `/implement`, `/herd-review`, `/screenshots`, and `/clean` work in those sessions. `/coordinate` needs T3 Code threads, so in a terminal session it says so and stops. The composer in T3 Code still lists each command once.

- T3 Code rewrites the installed copies when you change a playbook's settings or text, and after an app update. It only refreshes copies that are already installed.
- In a T3 Code thread on Claude, a command such as `/implement` at the start of a message runs the installed copy, whether you type it or pick it from the composer menu. A pick then adds the command itself instead of the line that links the playbook. Other providers, and a copy that is out of date, get the playbook the way they did before.
- A name your own skill, agent, or Claude command already uses is skipped. T3 Code never overwrites a file it did not write, and Settings lists each skipped name.
- An installed Claude skill runs ahead of a project's own skill with the same name. Uninstall, or turn that playbook off before you install, if a repository brings its own.
- A provider with no home folder on the machine shows as not found, and nothing is installed for it.
- **Uninstall** removes only the files T3 Code wrote.
- With the Labs switch off, the installed files stay as ordinary provider skills, and T3 Code still keeps them up to date. **Uninstall** stays in Settings until you remove them.
