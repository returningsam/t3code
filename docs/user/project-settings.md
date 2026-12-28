# Settings and project overrides

T3 Code separates **device preferences** (saved locally per browser/device, like Appearance and Confirmations) from **server settings** (stored on each environment, like Threads, Worktrees, and Source control).

## Scope and inheritance

Use the **"Applying settings for …"** selector at the top of Settings (web/desktop) or the header filter (mobile) to choose which **environment(s)** and **project** you are editing:

- **All environments**: Bulk-edits every currently connected environment (offline environments keep their values). Controls show **Mixed** where environments disagree. A model is saved only on the environments that have it.
- **Project scope**: Creates a project override for that setting without changing environment defaults. Settings that cannot be overridden appear read-only.
- **Inheritance order**: `Project override` → `Environment setting` → `t3.json` in the repo → `Built-in default`. Leave a setting on **Inherit** to defer to the next tier.
- Click the **layers icon** beside a server setting to inspect its inheritance chain, jump to overriding projects, or **Reset all** back to the environment default.
- Where environments disagree, the same menu groups them by value. **Apply to all** copies a group's value to every other connected environment.
- **Per-project providers**: With a project selected in **Settings → Providers**, toggling a provider enables or disables it for that project only (in either direction). Running turns finish; no new turns start on a disabled provider.

## Pin and archive projects

- **Pin**: Pinned projects sort first in project pickers, the command palette, the sidebar filter, and mobile (`mod+shift+p` on a highlighted row, or **Settings → Projects**).
- **Archive**: Archive finished projects in **Settings → Projects** (mobile: **Settings → Projects → Organize**). Archived projects leave pickers while keeping their threads, settings, and files; unarchive anytime from Settings.
- Pinning or archiving a project that exists on multiple machines requires all of those machines to be connected.

## Project icons and multi-repo projects

- **Icons**: In **Settings → Projects**, set an icon, emoji, monogram, or image (applies across checkouts). Without one, T3 Code generates a two-character monogram (or single CJK character) from the project name.
- **Multiple repositories**: See [Projects with several repositories](./multi-repo-projects.md).
- **Checkout folder**: If a checkout's folder moved, or you want it to use another folder on the same machine, choose **Change…** beside it in **Checkouts** on web or desktop. This points the checkout at the folder and doesn't move any files. The folder must already exist and can't belong to another project. Threads that don't run in a worktree use the new folder, and earlier turn diffs may not load if the new folder is a different repository.

## Worktree settings

Configure worktrees in **Settings → Worktrees** (environment default or project override):

- **Projects inside another repository**: A project folder that sits inside a repository without being committed to it can't start a worktree; T3 Code names that repository's root instead of checking out the whole parent tree. Add the repository root as the project, or run `git init` in the folder and create an initial commit.
- **Branch naming**: Choose a static prefix (default `wt/`; a `t3` or `t3code` part is dropped), model-selected semantic prefix (`feat/`, `fix/`), or custom instructions. With a static prefix, a thread or task that already has a title gets its branch name from that title. Characters Git rejects in a custom name are replaced, and a name that is already taken gets a numeric suffix. If generation fails or takes longer than 20 seconds, the worktree gets a temporary branch name. Each worktree's folder starts with its branch name, shortened if the name is long.
- **Container layout** (project scope, in Labs): For a repository whose main checkout sits in a folder named `main`, turn on **Settings → Labs → Worktree workflow tools**, pick the project, and turn on **Container layout** under **Repository layout** to keep new worktrees in a `worktrees/` folder beside `main/`. A project opened at the folder that holds `main/` puts its worktree threads there too, as long as `main/` is the only repository the project tracks. The thread works directly in that worktree. Each worktree goes on `<prefix>/<name>` in a folder named after the whole branch with `/` replaced by `-`, and the main checkout gets a `<name>` branch that tracks it, so `git pull` there picks up the worktree's commits. The prefix replaces the static branch prefix and defaults to `wt`. Starting a thread on a branch the main checkout already has puts the worktree on `<prefix>/<name>`, made from that branch or reused if it exists. The main checkout's branch tracks the worktree branch when it had no upstream or tracked its own remote branch, and catches up to it when it has no commits of its own and isn't checked out. For any other branch, run `t3 worktree track`. Pushing `<name>` from the main checkout publishes it under its own name and leaves it tracking the worktree branch. With the layout on, a new project opened at `main/` takes its title from the folder that holds `main/`, unless a `.wt` file names it. While Worktree workflow tools is off, T3 Code ignores the layout: new worktrees go in the usual worktree folder, and it neither reads nor writes `t3.json` or `.wt` beside `main/`.
- **Where the layout is stored**: T3 Code saves these settings in a `t3.json` in the folder that holds `main/` and `worktrees/`. That folder is outside the repository, so this file is separate from a `t3.json` at the repository root. It has three keys: `containerLayout` (`true` or `false`), `worktreeBranchPrefix` (default `wt`), and `projectBoard` (a GitHub project board as `owner/number`, set as **GitHub project board**). T3 Code reads the file the way it reads a repository's `t3.json`, so comments and trailing commas are allowed, and saving keeps any other keys in the file. It saves only to a file that is plain JSON. When that folder is inside another Git repository, T3 Code ignores its `t3.json`. The settings can't be changed in T3 Code in that case, or when the file has comments or trailing commas, isn't a JSON object, can't be read, or is a symbolic link.
- **Legacy `.wt` files**: A legacy `.wt` file beside `main/` turns the container layout on with the `wt` prefix and the file's project board while Worktree workflow tools is on and `t3.json` has no `containerLayout` key. The first time T3 Code creates a worktree in that folder or saves one of these settings, it copies those values into `t3.json`, creating the file if needed. It never changes or deletes `.wt`. A new project opened at `main/` takes its title from the file's name.
- **Convert to container layout**: For a clean Git main checkout that is not already in a `main/` folder, **Settings → Labs → Worktree workflow → Repository layout** offers **Convert…** when no threads are running on that project and every linked worktree is clean. Converting moves `<root>` into `<root>/main`, creates sibling `worktrees/` and `t3.json` with `containerLayout: true`, and runs `git worktree repair` for existing linked worktrees. The project stays at `<root>`, so `worktrees/` is inside it. Close editors, terminals, and dev servers open on `<root>` before converting.
- **Worktree commands**: With the container layout on, you can manage worktrees offline from a terminal. `t3 worktree new <branch>` and `t3 worktree rm <branch>` create and remove them. `t3 worktree track [<branch>]` makes `<branch>` in `main/` track the worktree's branch and catch up to it, and exits with code 1 when the two have diverged. `t3 worktree gc [--dry-run] [--all]` removes merged worktrees that are clean, haven't changed in the last hour, and have no process working in them. It leaves alone any worktree a T3 Code thread works in or that T3 Code made for a thread, whether or not T3 Code is running. If it can't read T3 Code's threads, it keeps every worktree it would have removed and says why. It finds squash-merged branches only when `gh` is installed and signed in, and skips them with a message otherwise. `--all` covers every repository where you've run `t3 worktree new` or `t3 worktree gc`.
- **Heavy-job queue** (environment scope, in Labs): With **Worktree workflow tools** on, **Settings → Labs → Worktree workflow → Heavy queue** shows whether the shared heavy-job lock (`/tmp/heavy-jobs.lock`) is idle or running, who holds it, and which jobs are waiting. Run heavy jobs (full test suites, typechecks, builds, and installs) one at a time across sessions from a terminal with `t3 run --queue heavy -- <command>`, inspect queue status offline with `t3 run --queue heavy --status [--json]`, or let full-access agents use the `t3_heavy_run` and `t3_heavy_status` MCP tools. Keep `git push` and other light commands outside the heavy queue so they do not wait behind long-running jobs.
- **Submodules** (under Advanced): Defaults to recursive checkout; set to **Top level only** or **Skip** (or `"worktreeSubmodules"` in `t3.json`) for repos with heavy nested submodules.
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `t3.json` to a repo-relative file of Git sparse-checkout patterns (non-cone syntax; requires Git 2.35+; enables `extensions.worktreeConfig`). Set Submodules to **Skip** if you don't want submodules initialized under excluded paths.
- **Worktree location** (per machine): Set an absolute path (e.g. `D:\worktrees` or `~/worktrees`) to store new worktrees elsewhere. Existing worktrees stay where they are; cleanup covers both folders.
- **Fast worktree checkout (beta)**: Enable **Settings → Labs → Fast worktree checkout** to start new threads sooner. On Windows and Linux, the worktree is prepared while you type the first message, and deleted after five minutes if you don’t send. On a Mac (Git 2.42+), new worktrees are cloned via APFS copy-on-write from a local cache, except for cross-drive paths, sparse checkouts, or Git LFS/filter repos.

### Storage cleanup

Enable automatic cleanup in **Settings → Worktrees → Cleanup** (off by default; runs on startup, on change, and hourly). Projects can set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.

- **Triggers**: Inactive days, days after settlement (`0` = next cleanup), merged PRs (including GitHub squash/rebase merges into the default branch), or settled/archived threads with no commits beyond the default branch.
- **Safety**: Active sessions and shared worktrees are never removed. **Keep worktrees with local changes** defaults to **Uncommitted changes** (protects tracked edits and untracked files; removes ignored files like `.env`/build output). Choose **Any local files** (also protects ignored files except `node_modules`) or **Edited tracked files** (protects tracked edits only).
- **Kept worktrees**: When a worktree is due but stays for its local changes, cleanup still deletes what can be reinstalled or rebuilt: Git-ignored `node_modules` folders, and Git-ignored folders that the tool that made them tagged as a cache with `CACHEDIR.TAG` (such as Cargo's `target`). Every other file stays, including `.env`. With **Any local files**, only `node_modules` goes. An ignore rule must name the folder itself: a rule for its contents, such as `node_modules/*`, does not count. Folders that contain a Git repository stay, and so do installs that would free under 50 MB, such as pnpm packages that share disk space with the pnpm store. The thread shows a notice. Your setup script does not run again, so reinstall before you continue.
- **Delete with deleted threads**: Enable **Delete worktrees with deleted threads** to automatically clean up safe worktrees once their last thread is deleted.
- **Scratch folders**: Inactive and settled rules also apply to [no-project scratch folders](./thread-sidebar.md#start-without-a-project) (skipped if they contain a Git repo or enabled scheduled task). Because scratch files aren't in Git, deleted files cannot be recovered.
- **Manual run**: Click **Delete now** in **Settings → Maintenance → Cleanup** to run rules immediately and inspect what was removed, kept, or orphaned (untracked folders are listed but never auto-deleted).
- **Captures and logs**: Browser captures and rotated logs have separate machine-wide retention periods.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** to fast-forward clean default-branch checkouts from their configured upstream. Skips checkouts with local changes, untracked files, local commits, other branches, or no upstream.

## Scheduled tasks and webhooks

Create and manage scheduled tasks in **Settings → Scheduled tasks** (web, desktop, and mobile).

- **Schedules**: Recurring fixed-time schedules use the target environment's time zone. **Once** uses your local time zone (runs on reconnect if offline).
- **Destination**: Choose **New thread each run**, **One thread (continue conversation)**, or **One thread (fresh session each run)**. Deleting a target thread deletes tasks bound to it; archiving a target thread causes runs to fail (settle it instead).
- **Delivery** applies when runs continue a conversation in one thread. **Queue** waits for the current turn to finish. This is the default. Choose **Steer or start** to reach an agent that stays in one long turn. It sends the prompt to the active turn if the agent can accept it without interrupting work. It queues the prompt during approvals, questions, compaction, or a queue pause. Both modes start a turn if the thread is idle. Web and desktop show **Queued** while the prompt waits.
- **Quiet runs**: A successful run with no reply (for example, a check that found nothing) moves its thread to Settled without a completion alert, even if the thread was active. The thread stays if, for example, it is pinned, snoozed, has auto-settle turned off for that thread, watches a pull request, or waits on you or on work. If that changes later, the earlier check does not settle it. A reply, a failure, or a question works as usual.
- **Controls**: Edit, pause, resume, run now (except webhook tasks), or delete from the list.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). A public URL requires a [T3 Connect](./remote-access.md) tunnel; click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer T3 Connect webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.
