# Antigravity CLI

T3 Code can run the Antigravity CLI (`agy`) you already installed and signed in to. It uses
agy's own login, models, settings, and conversation history, so T3 Code has no sign-in step
for this provider. To have T3 Code install Google's Antigravity agent and sign in for you,
use [Antigravity](./providers-antigravity.md) instead.

## Set up the Antigravity CLI

1. Install the [Antigravity CLI](https://antigravity.google) on the machine that runs the
   T3 Code server. Run `agy` in a terminal there and sign in.
2. Open **Settings → Providers**, choose that environment, and enable **Antigravity CLI**.

T3 Code requires agy 1.5.1 or newer for ACP support. Set **Binary path** if agy is not on the
server's `PATH`. If the provider reports that agy is not signed in, run `agy` in a terminal on
that machine to sign in, then refresh the provider.

## Models and threads

T3 Code shows the models agy lists. **agy default** runs the model selected in agy itself. A
model that agy lists at several effort levels appears once, with an effort picker.

Each thread is one agy conversation. T3 Code resumes it after a server restart, a model
change, or **Stop**. Threads support live prompt steering, structured questions, subagents,
native image and file attachments, T3 Code's MCP tools, and
[projects with several folders](./multi-repo-projects.md) via ACP additional directories.

T3 Code's Plan mode toggle and conversation rollback are unavailable on this provider, and
this provider does not generate commit messages, pull request text, or thread titles.

## Slash commands

The composer offers two groups of agy slash commands:

- **Conversation commands** (`/compact`, `/goal`, `/plan`, `/grill-me`, `/learn`, `/schedule`,
  `/browser`) run inside the active agy conversation. Thread compaction uses `/compact`, and
  `/plan` runs agy's own planning prompt even though T3 Code's Plan mode toggle is unavailable.
- **CLI utility commands** (`/usage`, `/credits`, `/changelog`, `/skills`, `/agents`, `/hooks`,
  `/permissions`, `/plugin`, `/config`, `/effort`, `/help`) run as standalone agy commands and
  return their output in the thread without adding them to the agy conversation. Typing `/quota`
  or `/settings` runs `/usage` or `/config`.

T3 Code handles `/model`, `/clear`, and `/btw` natively in the composer. Terminal-only agy
commands (`/statusline`, `/context`, `/title`, `/diff`, `/codesearch`, `/artifact`, `/copy`,
`/keybindings`, `/tasks`, `/resume`, `/rewind`, `/fork`, `/rename`, `/add-dir`, `/open`,
`/feedback`, `/voice`, `/remote-control`, `/mcp`, `/logout`, `/exit`) are not bridged.

## Skills

The composer lists the skills agy loads for the thread's folder: built-in skills, user skills
(`~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, `~/.agents/skills`), project
skills (`.gemini/skills`, `.agents/skills`, `.agent/skills`), and the skills of enabled plugins
in `~/.gemini/config/plugins`, named `<plugin>:<skill>`. See
[commands and skills](./composer.md#commands-and-skills) for invoking them. agy loads a skill
only when its `/name` opens the message, so T3 Code moves the skills you pick to the front when
it sends. It also moves a skill's `/name` that starts a later line, outside code blocks, so a
message with a note before the command still loads the skill.

## Quota and usage limits

T3 Code reads agy's model quota limits and shows them in [Usage → Limits](./usage.md#subscription-limits) and
`/usage-limits`. Running `/usage` or `/quota` in a thread also refreshes those limits.

## Permissions

Antigravity CLI supports interactive approval prompts and all four
[permission modes](./permission-modes.md):

- **Supervised** asks for approval before commands, edits, and tool calls.
- **Auto-accept edits** allows file edits and T3 Code's MCP tools, and asks for other actions.
- **Auto** lets agy review actions and runs T3 Code's MCP tools without asking. When agy's
  review flags a command or file edit that your agy allow rules cover, T3 Code lets it run.
  When it flags anything else, T3 Code denies it and the agent keeps working without it. To
  approve those actions yourself, set **Auto mode escalations** to **Ask me** in the instance
  settings.
  If an account does not advertise native Auto mode, Auto falls back to Supervised approval
  prompts.
- **Full access** allows every action without approval prompts.

### Allow rules in Auto

agy doesn't apply the `permissions` rules in `~/.gemini/antigravity-cli/settings.json` when
T3 Code runs it, so its review flags actions your rules already allow. In Auto, T3 Code
checks each flagged command and file edit against those rules itself, rereading the file every
time, so a change applies to the next action. It reads only that global file, not
per-project agy settings or the shared rules in `~/.gemini/config/config.json`.

#### Commands

- A `command(<prefix>)` allow rule covers a command whose words start with the rule's words.
  `command(gh pr)` covers `gh pr view 12` but not `gh prx`. `command(*)` and `regex:` allow
  rules are ignored.
- A deny or ask rule for a program stops T3 Code from running any command of that program.
  `command(git push --force)` in your deny list means no flagged `git` command runs. If T3
  Code can't read a deny or ask rule, such as a `regex:` rule or one with `*`, it doesn't
  apply your allow rules at all.
- Every command joined by `&&`, `||`, `;`, or `|` must match. `cd <dir>` and leading `LANG`
  or `LC_*` variables with plain values such as `en_US.UTF-8` are accepted without a rule, and
  T3 Code matches the command inside `env`, `timeout`, `nohup`, `nice`, and
  `t3 run --queue heavy` (with optional `--fg` and `--base-dir <dir>` before `--`). T3 Code's
  own launcher at `~/.t3/bin/t3`, written with `~` or in full, counts as `t3`; another file named
  `t3` never does. Unknown
  flags or a missing inner command on `t3 run --queue heavy` never match. Keep `git push` and
  other light commands outside the heavy queue so they do not sit behind long-running jobs.
- `git -C <dir> status` matches the same rules as `git status`.
- `lockf -k /tmp/heavy-jobs.lock <command>`, the lock `t3 run --queue heavy` uses, also matches
  by its inner command, and numeric `HEAVY_JOBS_LOCKED` and `VITEST_MAX_WORKERS` variables are
  accepted. `lockf` on any other file never matches.
- A command that starts with another environment assignment, such as `GH_TOKEN=x gh pr view`,
  matches only a rule that starts with the same assignment.
- A line never matches if it uses `$` expansion, backticks, globs such as `*.ts`, braces,
  subshells, input redirects, or output redirects to anything but `/dev/null`. `2>&1` is fine.
  Options that run another program, such as `git -c` or `--exec`, also never match, and
  neither do abbreviations of those options.

#### File edits

- A `write_file(<absolute path>)` allow rule covers that file, or that folder and everything in
  it. `write_file(/tmp)` covers `/tmp/report/notes.md`. `write_file(*)`, `write_file(/)`, and
  relative paths are ignored.
- A folder rule covers every file in the folder, including hidden ones such as `.git/hooks`. Name
  the narrowest folder that works.
- T3 Code follows symlinks and `..` first, so a link inside an allowed folder doesn't let the
  agent write outside it. Write the rule with the folder's real path and letter case: a rule whose own path runs
  through a symlink is ignored, except macOS's `/tmp`, `/var`, and `/etc`.
- A `write_file` or `read_file` deny or ask rule for a path wins over an allow rule. If T3 Code
  can't read one of those rules, such as one with `*` or a relative path, it doesn't apply your
  `write_file` allow rules at all.
- The rules cover creating and editing files. A delete or rename is never covered, and agy does
  both with shell commands, which need a `command(...)` rule.
- No rule covers `~/.gemini`, or the file `settings.json` links to, because an edit there could
  add more rules.

Flagged actions that don't match follow the **Auto mode escalations** setting.

#### Heavy commands

With **Settings → Labs → Worktree workflow tools** on, a **Deny and continue** instance declines
a flagged full test suite, build, typecheck, or lint run that doesn't go through the heavy queue,
even when your allow rules cover it, and tells the agent to rerun it as
`~/.t3/bin/t3 run --queue heavy -- <command>`. It names the launcher by its full path because
agy's shell may not have `t3` on PATH. Commands under `lockf -k /tmp/heavy-jobs.lock` or with
`HEAVY_JOBS_LOCKED=1` count as queued, and a run that names one or two test files is left alone.
T3 Code only sees commands agy's review flags, so this doesn't catch a command agy runs without
flagging it. **Ask me** instances don't change.
