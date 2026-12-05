# Antigravity CLI

T3 Code can run the Antigravity CLI (`agy`) you already installed and signed in to. It uses
agy's own login, models, settings, and conversation history, so T3 Code has no sign-in step
for this provider. To have T3 Code install Google's Antigravity agent and sign in for you,
use [Antigravity](./providers-antigravity.md) instead.

## Set up the Antigravity CLI

1. Install the [Antigravity CLI](https://antigravity.google) on the machine that runs the
   T3 Code server. Run `agy` in a terminal there and sign in.
2. Open **Settings → Providers**, choose that environment, and enable **Antigravity CLI**.

T3 Code supports agy 1.3.3 or newer. Set **Binary path** if agy is not on the server's `PATH`.
If the provider reports that agy is not signed in, run `agy` in a terminal on that machine to
sign in, then refresh the provider.

## Models and threads

T3 Code shows the models agy lists. **agy default** runs the model selected in agy itself. A
model that agy lists at several effort levels appears once, with an effort picker.

Each thread is one agy conversation. T3 Code resumes it after a server restart, a model
change, or **Stop**. Attachments reach agy as saved file paths that the agent opens with its
tools. T3 Code's Plan mode toggle and rewinding a conversation are unavailable, agents on this provider cannot
use T3 Code's MCP tools, and this provider does not write commit messages, pull request text,
or thread titles.
In a [project with several folders](./multi-repo-projects.md), agy works only in the thread's
working folder.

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
it sends.

## Quota and usage limits

T3 Code reads agy's model quota limits and shows them in [Usage → Limits](./usage.md#subscription-limits) and
`/usage-limits`. Running `/usage` or `/quota` in a thread also refreshes those limits.

## Permissions

agy cannot ask for approval when T3 Code runs it, so the provider offers two
[permission modes](./permission-modes.md):

- **Full access** lets agy run every action without its permission checks.
- **Supervised** runs agy under its own permission rules. agy blocks any action those rules
  do not allow, and the thread lists what it blocked. Switch the thread to **Full access**,
  or add allow rules to agy's settings, to let those actions run.

A thread set to **Auto-accept edits** or **Auto** runs in **Supervised**.
