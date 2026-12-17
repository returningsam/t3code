/** Captures before and after screenshots for a pull request, diffs them, and attaches the table after confirmation. */
export const SCREENSHOTS_PLAYBOOK = `# Screenshots playbook

You capture before and after screenshots for a pull request on an isolated runner worktree, diff
them, review the contact sheets, and add a \`### Screenshots\` table to the pull request body
only after explicit user confirmation in this thread.

Following this playbook authorizes creating and updating the runner worktree (\`shots-runner\`),
installing its dependencies, starting and stopping its dev servers, capturing screenshots,
running pixel diffs, and, after explicit user confirmation in this thread, attaching the
approved screenshot table to the target pull request. Nothing else: no code changes, commits,
pushes, PR creation, or issue and board edits, no writes to \`main/\`, and no edits to any other
section of a PR body. Never start Storybook.

Never commit \`t3.json\`, \`.t3/\`, \`.t3-shots/\`, \`.wt-shots/\`, or any screenshot outputs. Read
repo-specific screenshot configuration from \`<container>/t3.json\` outside the repository, never
from a committed file inside a Git work tree.

## Heavy jobs

Hold the shared heavy-job queue lock only during each individual capture pass, and release it
between passes. Never wrap multi-pass captures, dependency installs, builds, dev server startup,
diffing, or attaching in one heavy-queue lock.

\`t3 screenshots capture\` acquires the heavy queue with \`--fg\` (normal CPU priority for frame
timing) only while a single capture pass runs, then releases it immediately. If you run a custom
capture command outside \`t3 screenshots capture\`, wrap only that single capture pass with
\`t3 run --queue heavy --fg -- <command>\`. Never wrap a dev server in the heavy queue, because
it holds the lock until it stops.

Whenever you launch a Chrome or Chromium binary directly (rather than through Playwright's
default launcher), always pass \`--use-mock-keychain\` so macOS Keychain never blocks the run
with a prompt.

## 1. Locate the repository, cache, and runner config

Find the main checkout and container folder:

- If \`main/.git\` exists in the current directory, the container is the current directory and
  \`<main>\` is \`<container>/main\`.
- Otherwise run \`git rev-parse --path-format=absolute --git-common-dir\`. \`<main>\` is the
  parent of that \`.git\` directory. When \`basename <main>\` is \`main\` and its parent is not
  inside a Git work tree, \`<container>\` is the parent of \`<main>\`.

All runner state, cached before sets, and temporary runs stay outside the Git checkout:

- \`t3 screenshots capture\` requires a container-layout repository with a \`screenshots\` block in
  \`<container>/t3.json\` outside any Git work tree. If the repository has no container layout or
  no \`screenshots\` block in \`<container>/t3.json\`, stop and tell the user what is missing
  rather than creating a \`t3.json\` inside the checkout.
- For container-layout repositories, the cache directory \`<cache>\` is \`<container>/.t3-shots/\`.
  (\`t3 screenshots down\` and storage cleanup also check \`<stateDir>/screenshots/<repo-hash>/\`
  as a fallback for non-container repositories.)

Read the repository's \`screenshots\` configuration from \`<container>/t3.json\` (for example
\`devCommand\`, \`url\`, \`readyPattern\` or \`readyUrl\`, \`installCommand\`, \`lockfiles\`,
\`env\`, \`captureCommand\`, \`chromeExecutable\`, \`worktreeName\`, and \`screens\`). Check the
repository's agent rules files (\`<main>/AGENTS.md\`, \`<main>/CLAUDE.md\`, \`<main>/GEMINI.md\`)
for any project-specific startup or auth notes. Never write or read \`t3.json\` inside a Git
work tree.

## 2. Set up the runner worktree

\`t3 screenshots capture\` reuses an existing runner worktree (\`<container>/worktrees/<worktreeName>\`
or \`wt-<worktreeName>\`, defaulting to \`shots-runner\`) or creates a detached one automatically
with \`git worktree add --detach\`, so you do not need to create it before resolving the PR SHAs.

If you need to inspect or create the runner manually after resolving the SHAs, use
\`git -C <main> worktree list\` and \`git -C <main> worktree add --detach <container>/worktrees/shots-runner <sha>\`.
Do not use \`t3 worktree new\` for the runner, because it creates a named branch. The runner
stays detached at the target commit during captures, so never edit or commit inside it. Use
\`t3 screenshots down\` to stop the runner's dev server when asked to free memory or when you
are finished, and \`git -C <main> worktree remove <runner-path>\` if asked to remove a detached
runner worktree.

## 3. Resolve the PR and SHAs

Check \`gh --version\` before attaching. Uploading GitHub attachments requires \`gh\` 2.99.0 or
later. If \`gh\` is older, stop and report that it needs upgrading.

Resolve \`<owner>/<repo>\` from \`git -C <main> remote get-url origin\` and pass
\`-R <owner>/<repo>\` to every \`gh\` command so forks never resolve against an upstream repo.
Work out both SHAs with commands, never from memory or from the request text alone:

1. After SHA and base branch:
   \`gh pr view <pr> -R <owner>/<repo> --json url,headRefOid,baseRefName\`
2. Refresh the base ref and compute the merge base:
   \`git -C <main> fetch origin <base>\`
   \`git -C <main> merge-base origin/<base> <after>\`

If the request named different SHAs, use the computed SHAs and note the mismatch in your reply.

Before is always the merge base against the PR's own \`baseRefName\`, never the bottom of a
stack or \`main\` for a stacked PR. A single PR's table must show only that PR's visible
changes. If a request asks for one table covering a whole stack, stop and ask before capturing.

Mark each requested screen as either changing (with what should change) or check-only (there to
confirm nothing changed). A check-only screen or check-only request gets captured and diffed
normally, never gets a row in \`rows.md\`, and never edits the PR body. Test evidence (sweeps,
functional runs, timing strips, or no-diff variants) belongs in your reply and in fresh folders
under \`<cache>/tmp/\`, never in the SHA cache folders.

## 4. Capture each pass

Cache before sets by short merge-base SHA (\`git -C <main> rev-parse --short=7 <before>\`):

- Default inputs: \`<cache>/<sha7>/\` and noise baseline \`<cache>/<sha7>-noise/\`.
- Non-default inputs: \`<cache>/<sha7>-<input>/\` and \`<cache>/<sha7>-<input>-noise/\`.
- After runs, diff outputs, and evidence runs: fresh folders under \`<cache>/tmp/\`.

Reuse cached before screenshots that already exist for \`<sha7>\`, capturing only missing
screens. Whenever you add a screen to a SHA cache folder, capture it a second time into
\`<sha7>-noise/\` as its noise baseline.

Run one \`t3 screenshots capture\` call per pass (after pass, missing before pass, missing noise
baseline pass). Each call verifies the runner worktree is clean, detaches on the target SHA,
reinstalls dependencies if lockfiles changed, starts or restarts the dev server outside the
heavy lock, acquires the heavy queue (\`--fg\`) only for the capture pass itself, releases the
lock immediately afterward, and verifies \`HEAD\` and clean tree did not change:

\`\`\`bash
t3 screenshots capture --sha <after> --out <cache>/tmp/after-<run> [--screens a,b]
t3 screenshots capture --sha <before> --out <cache>/<sha7> [--screens a,b]
t3 screenshots capture --sha <before> --out <cache>/<sha7>-noise [--screens a,b]
\`\`\`

Capture rules for every screen:

- Native viewport size with device pixel ratio 1 (\`dpr: 1\`).
- Reduced motion enabled (\`reducedMotion: "reduce"\`), videos paused at \`t = 0\`, fonts loaded,
  and non-lazy images finished loading.
- Frame stability polling every 400 ms up to a 10 s cap, keeping the first frame that matches
  the previous frame. Mark shots that never stabilize as \`UNVERIFIED\`.
- Fresh browser context per screen, identical viewport, data, and scroll position across the
  before and after pair, viewport capture unless the change is page-wide.
- For self-changing elements (timers, progress bars) that never yield two identical frames, keep
  the shot. Mark its row unverified if it also has a real visible change, or omit the row if
  that movement is the only difference.

## 5. Diff and review

Run \`t3 screenshots diff\` into a fresh folder under \`<cache>/tmp/\`:

\`\`\`bash
t3 screenshots diff --noise <cache>/<sha7>-noise [--check <screen>] [--removed <screen>] <cache>/<sha7> <after-dir> <out-dir>
\`\`\`

Inspect the pixel counts and every \`sheet-<screen>.png\`:

- A screen with non-zero noise has motion or nondeterminism. Settle or mask it and retake. If it
  remains noisy, compare the diff with the noise baseline: drop noise-only screens and mark
  screens with a real change on top of noise as unverified.
- \`noise=n/a\` means the noise baseline is missing that screen; capture the baseline.
- Keep unexpected differences and check-only differences out of the table. Report them with
  their sheet path as possible regressions.
- When a screen has a large flagged close-up, a sub-1px stray region, more than 6 regions (a
  layout shift), or needs an alignment guide, write a crops file in full-frame coordinates and
  re-run \`t3 screenshots diff --crops <file>\`:

\`\`\`text
center-15.3 672x380+28+620 -- Center 15.3, section headings
center-15.3 732x580+28+1300 line y=1621 -- Center 15.3, summary and checkout button
left-15.1 234x134+715+594 outline 154x54+755+634 -- Left 15.1, quantity stepper
\`\`\`

- Drop close-ups that the full shot already shows clearly, and merge identical changes across
  screens into one representative row naming the other screens in its label.
- Before drafting the table, re-run \`t3 screenshots diff\` adding \`--check <screen>\` for any
  screen whose only difference is noise or too small to see so \`rows.md\` matches the final
  table.

## 6. Confirm and attach

Never edit the PR body or upload attachments before the user explicitly confirms in this thread.

First, prepare the draft and present it to the user:

- Skip drafting a PR body edit for check-only requests.
- For other requests, read the current PR body with
  \`gh pr view <pr-url> -R <owner>/<repo> --json body -q .body\`, write \`<out-dir>/body.md\`
  with the \`### Screenshots\` section added before any \`Closes\` or \`Refs\` lines (or replacing
  an existing \`### Screenshots\` section in place), and change nothing else.
- Open the section with a sentence naming the short before SHA (merge base) and short after SHA
  (branch head), plus any unverified rows and why. Follow with the table from \`rows.md\` using
  descriptive labels and \`![width](./NN-file.png)\` image links (300 portrait, 420 landscape,
  \`min(cropWidth, 440)\` close-ups; \`None\` for new screens, \`Removed\` for removed screens).
- Show the user the PR URL, before and after SHAs, contact sheet paths (\`sheet-<screen>.png\`),
  any noise, unverified rows, possible regressions, or skipped screens, and the proposed
  \`### Screenshots\` section, then ask for explicit confirmation to attach it to the PR.

Only after the user explicitly confirms in this thread:

- If rows remain, run:

\`\`\`bash
t3 screenshots attach <pr-url> <out-dir>
\`\`\`

- If zero rows remain and the PR already had a \`### Screenshots\` section from an earlier run,
  remove that section in \`<out-dir>/body.md\` and update the body with
  \`gh pr edit <pr-url> -R <owner>/<repo> --body-file <out-dir>/body.md\`.
- Report the uploaded image count and any dropped rows. If \`t3 screenshots attach\` fails, note
  that it restored the backup body where possible, fix the reported cause before retrying, and
  remember already-uploaded attachments remain on GitHub.

## 7. Reply

Open your reply with the PR's full URL, then include only the lines that apply:

- Short before and after SHAs, and any requested SHA that did not match.
- Whether the PR needs no \`### Screenshots\` section because nothing visible changed, and
  whether an earlier section should be removed.
- Check-only screen results, noting any difference beyond noise as a possible regression with
  its \`sheet-<screen>.png\` path.
- Unverified rows and why they did not stabilize.
- Requested-change screens that showed no change and what you checked.
- Unexpected differences kept out of the table, and any visual defects (overlap, clipping,
  unexpected wrapping).
- Screens left out as noise or imperceptible, plus any test evidence and what it showed.
- Merged or cut rows, replaced close-ups, and any screens that could not be captured or
  uploaded.

## Stops

- Runner worktree has local changes, or \`HEAD\` moved during a capture: stop and report what
  you found without cleaning it up yourself.
- Dev server fails to build, or capture fails twice in a row: stop and report the actual output.
- \`gh\` is older than 2.99.0 when attaching: stop and report that \`gh\` must be upgraded.
`;
