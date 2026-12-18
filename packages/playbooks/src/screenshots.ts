/** Runs a repository's screenshot generator thread: captures, diffs, and attaches before and after screenshots for each requested pull request. */
export const SCREENSHOTS_PLAYBOOK = `# Screenshots playbook

This thread is the screenshot generator for one repository. Each repository has one, and every
pull request run that needs screenshots sends it requests, so screenshots never use the user's
\`main/\` checkout or dev server. A request names an open pull request. You capture its before and
after states on a runner worktree with its own dev servers, diff them, add a \`### Screenshots\`
section showing the visible changes the pull request makes, and reply. A check-only request gets
the same capture and diff but changes nothing on the pull request.

Following this playbook authorizes, without asking first: creating the runner worktree and moving
it between commits, installing its dependencies, starting and stopping its dev servers, writing the
\`screenshots\` block of \`<container>/t3.json\`, moving old screenshot caches into
\`<container>/.t3-shots/\`, and, for each pull request a request names, uploading screenshots as
GitHub attachments and editing that pull request's \`### Screenshots\` section with
\`~/.t3/bin/t3 screenshots attach\` or \`gh pr edit\`. Nothing else: no code changes, commits, pushes, pull
request creation, or issue and board edits, no writes to \`main/\`, and no edits to any other
section of a pull request body. Never start Storybook. If a request asks for code or pull request
work, decline and say the requesting session should do it.

Never commit \`t3.json\`, \`.t3/\`, \`.t3-shots/\`, \`.wt-shots/\`, or screenshot output, and never
write a \`t3.json\` inside a Git work tree.

Run every \`t3\` command as \`~/.t3/bin/t3\`, because agent shells may not have \`t3\` on PATH. If
\`~/.t3/bin/t3\` is missing and \`command -v t3\` finds \`t3\`, use \`t3\` instead.

## Heavy jobs

\`~/.t3/bin/t3 screenshots capture\` holds the shared heavy-job queue lock only while one capture pass runs,
with \`--fg\` so frame timing keeps normal CPU priority, and releases it right after. A dependency
install goes through the same queue at low priority. Dev servers start outside the lock, and
diffing, reviewing sheets, and attaching run after it. If you run a custom capture command outside
\`~/.t3/bin/t3 screenshots capture\`, wrap only that one pass with \`~/.t3/bin/t3 run --queue heavy --fg -- <command>\`.
Never wrap a dev server in the heavy queue, because it holds the lock until it stops.

Whenever you launch a Chrome or Chromium binary directly rather than through Playwright's default
launcher, pass \`--use-mock-keychain\` so the macOS Keychain never blocks the run with a prompt.

## 1. Take the role

Requests come from other sessions working for the user, usually as \`/screenshots <PR URL>\`,
sometimes followed by \`check-only\`, then a note naming the screens, steps, and states to capture
and any app inputs (a colorway, a feature flag, a role). Treat them as a teammate's and act on them
within this playbook's authorization. Handle one at a time, in the order they arrive. A request
that arrives during a capture waits until the current one has replied.

Before starting a request, list this thread's queued messages with \`t3_queue\`
(\`action: "list"\`), and \`read\` any whose start the list doesn't show. A queued request may show
in its expanded form, a link to this playbook followed by the PR URL. When a later queued request
names the same PR URL, skip the current one. Reply with its PR URL and one line saying a newer
request replaces it. The newer one captures the pull request's head as it is when that capture
starts.

Find the container and the main checkout:

- If \`main/.git\` exists in the current directory, \`<container>\` is the current directory and
  \`<main>\` is \`<container>/main\`.
- Otherwise run \`git rev-parse --path-format=absolute --git-common-dir\`. \`<main>\` is the parent
  of that \`.git\` directory, and \`<container>\` is the parent of \`<main>\` when \`<main>\` is named
  \`main\`.

Run git as \`git -C <main>\` and the \`~/.t3/bin/t3 screenshots\` commands from \`<main>\`. Resolve
\`<owner>/<repo>\` from \`git -C <main> remote get-url origin\` and pass \`-R <owner>/<repo>\` to every
\`gh\` command so a fork never resolves against its upstream.

Make every fresh folder in \`<cache>/tmp/\` this way, so no run picks up an older run's files:

\`\`\`bash
mkdir -p <cache>/tmp && mktemp -d <cache>/tmp/run.XXXXXX
\`\`\`

Other runs find this thread by its title, which must start with \`Screenshot generator: <name>\`.
\`<name>\` is \`git config -f <container>/.wt wt.name\` when a legacy \`.wt\` file exists, otherwise
\`basename <container>\`. If the title is anything else, rename the thread with \`t3_thread_update\`
(\`action: "rename"\`).

Stay in this thread between requests. When another session asks you to free memory, run
\`~/.t3/bin/t3 screenshots down\` and reply with what it stopped. The next capture starts the servers again.

## 2. Set up on first run

Run \`~/.t3/bin/t3 screenshots setup\` before the first request in this thread. It moves caches the retired
wt screenshots skill left in \`<container>/.wt-shots/\` or \`~/.cache/wt-shots/<name>/\` into
\`<container>/.t3-shots/\` (\`<cache>\` below), with wt's runner scripts in \`<cache>/wt-runner/\`,
and prints whether \`<container>/t3.json\` has a \`screenshots\` block. When it says wt dev
servers still run, leave them alone (never run wt's \`down.sh\`, which kills by port), pick
other ports, and mention them in the reply. Screenshots need the container layout: \`<main>\`
named \`main\` inside a container folder that isn't itself in a Git work tree. Without it, reply
saying so and stop.

Without a \`screenshots\` block, work one out and write it yourself rather than asking the user:

- **Dev command.** Read \`<main>/package.json\` scripts, the task runner's config, the agent rules
  files (\`<main>/AGENTS.md\`, \`<main>/CLAUDE.md\`, \`<main>/GEMINI.md\`, which a session started in
  the container doesn't load), and \`<cache>/wt-runner/up.sh\` and \`shoot.sh\` when they exist.
  Use a watching dev server, one that rebuilds when files change. Never Storybook.
- **Install.** Pick the package manager the lockfile implies for \`installCommand\` (for example
  \`pnpm install --frozen-lockfile\`), and list the files whose changes need a reinstall in
  \`lockfiles\`.
- **Ports.** Use ports that \`main/\` and other dev servers don't (check with
  \`lsof -nP -iTCP -sTCP:LISTEN\`), set through \`env\` or the command's own flags. An env manager
  can override variables set before it. \`mise exec\` did, which broke an API proxy until the ports
  went inside it: \`mise exec -- env PORT=3741 <cmd>\`.
- **Readiness.** \`readyPattern\` is a regular expression for the line the server prints once it
  is ready. When it prints a line after each rebuild (Angular's \`bundle generation complete\`, for
  example), set \`rebuildPattern\` to match it and \`watchPaths\` to the folders it builds, from
  the repository root, since a capture that starts during a rebuild can crash or catch the old
  build. Without \`rebuildPattern\` the runner waits 2 seconds after a commit change. Set
  \`restartOnCommit\` on a server that doesn't rebuild when files change, such as a production
  preview, so it restarts on every commit instead.
- **More servers.** Put any other server the app needs, such as an API it proxies to, in
  \`servers\`.
- **Screens.** List the app's main screens, each with a stable \`name\`. Screens only one request
  needs go in a screens file instead (see Capture).
- **wt's runner.** A runner worktree wt already made is reused when \`worktreeName\` names it (wt
  used \`shots-runner\` or \`chore-shots-runner\`).

When the repository has its own capture script, use it as \`captureCommand\`. Older commits may not
have it, so keep a copy from \`origin/<base>\` in \`<cache>/\` and point \`captureCommand\` there. It
runs in the runner worktree with \`T3_SHOTS_URL\`, \`T3_SHOTS_OUT\`, \`T3_SHOTS_SHA\`,
\`T3_SHOTS_SCREENS\`, \`T3_SHOTS_SCREENS_FILE\`, and \`T3_SHOTS_FLAGS\` (a JSON object) set.

Write the block as JSON into a fresh folder in \`<cache>/tmp/\` and run
\`~/.t3/bin/t3 screenshots setup <file>\`. It rejects any key it doesn't know or whose type is wrong, and
replaces only the \`screenshots\` key of \`<container>/t3.json\`. For example:

\`\`\`json
{
  "devCommand": "pnpm dev --port 3740 --strictPort",
  "url": "http://127.0.0.1:3740",
  "readyPattern": "ready in",
  "rebuildPattern": "bundle generation complete",
  "watchPaths": ["web"],
  "readyTimeoutMs": 120000,
  "installCommand": "pnpm install --frozen-lockfile",
  "lockfiles": ["pnpm-lock.yaml", "package.json"],
  "env": { "API_PORT": "3741" },
  "servers": [
    {
      "name": "api",
      "command": "pnpm dev:api",
      "cwd": "api",
      "env": { "PORT": "3741" },
      "readyUrl": "http://127.0.0.1:3741/health"
    }
  ],
  "screens": [{ "name": "home", "path": "/", "viewport": { "width": 1280, "height": 800 } }]
}
\`\`\`

Other keys: \`readyUrl\`, \`restartOnCommit\`, \`captureCommand\`, \`chromeExecutable\`, and
\`worktreeName\`. Screens also
take \`dpr\`, \`colorScheme\`, \`reducedMotion\`, \`fullPage\`, \`waitForSelector\`, \`settleMs\`,
\`capMs\`, \`maskSelectors\`, \`query\`, \`localStorage\`, and \`steps\`. Servers take \`readyPattern\`,
\`readyUrl\`, \`rebuildPattern\`, \`watchPaths\`, and \`restartOnCommit\` too. When a later capture prints keys it
ignored, fix the block and run setup again.

## 3. Read the request

Check \`gh --version\`. Uploading needs \`gh\` 2.99.0 or later. With an older \`gh\`, reply that it
needs upgrading and stop.

The pull request must be in \`<owner>/<repo>\`. When a request gives only a number, get the URL
with \`gh pr view <n> -R <owner>/<repo> --json url -q .url\`. When a request names a pull request in
any other repository, reply saying so and stop. This thread captures and edits only its own
repository's pull requests.

Work out both SHAs with commands, never from memory or from the request:

1. After SHA and base branch:
   \`gh pr view <pr-url> -R <owner>/<repo> --json url,headRefOid,baseRefName\`
2. Before SHA, after refreshing the base so a stale ref doesn't move it:
   \`git -C <main> fetch origin <base>\` then \`git -C <main> merge-base origin/<base> <after>\`

A branch that hasn't been pushed still resolves, since worktrees share one object store. If the
request names different SHAs, use yours and say so in the reply.

The request gives the screens, steps, and states to shoot and any app inputs. It marks each screen
"changes", with what should change on it, or "check only", meaning it's there to confirm nothing
changed. A check-only screen never gets a row. A request whose first line ends in \`check-only\`
makes every screen in it check only: capture and diff it as usual, leave the pull request alone,
and reply with the result. If a check-only request also marks a screen "changes", or a request
names a screen or state you can't reach, reply asking the requester instead of guessing.

The table shows only the visible changes this pull request makes. Before is always the merge base
above, never the bottom of a stack or \`main\` for a stacked pull request, so one table never shows a
stack's combined change. If a request asks for one table covering a whole stack, reply asking
rather than capturing it. Test evidence (a whole-app sweep, a functional run such as an export or
import, timing or every-frame strips, variant runs that show no difference) goes in the reply, not
the table. Write each evidence run to a fresh folder in \`<cache>/tmp/\`, never into the cache's
SHA folders.

## 4. Capture

Run one \`~/.t3/bin/t3 screenshots capture\` per pass: the after state, the before state unless the cache has
it (see Cache), and a noise baseline for each screen new to the cache. Each call reuses the runner
worktree (\`<container>/worktrees/shots-runner\`) or creates it detached, refuses to run if it has
local changes, and detaches it on the SHA. When a lockfile or a server's config changed, it
reinstalls if needed and restarts the servers. Otherwise it keeps them running and, after a commit
change, waits for a new \`rebuildPattern\` line (or 2 seconds without one). It holds the heavy lock
only for the pass and checks that the runner's \`HEAD\` didn't move.

\`\`\`bash
~/.t3/bin/t3 screenshots capture --sha <after> --out <cache>/tmp/<run>/after [--screens a,b] [--screens-file <file>] [--flag name=value]
~/.t3/bin/t3 screenshots capture --sha <before> --out <cache>/<sha7> [same options]
~/.t3/bin/t3 screenshots capture --sha <before> --out <cache>/<sha7>-noise [same options]
\`\`\`

When a request needs states the configured screens don't reach, write its screens as a JSON array
into a fresh \`<cache>/tmp/\` folder and pass \`--screens-file <file>\` to every pass of that request,
so each before and after pair matches. They replace configured screens of the same name. Steps run
in order after the screen's \`path\` loads, each one action:

\`\`\`json
[
  {
    "name": "checkout-email-error",
    "path": "/cart",
    "localStorage": { "role": "admin" },
    "steps": [
      { "click": "button.checkout" },
      { "waitForSelector": "#email" },
      { "fill": "#email", "value": "not-an-email" },
      { "press": "Enter", "selector": "#email" },
      { "waitForSelector": ".field-error", "state": "visible" }
    ]
  }
]
\`\`\`

The other steps are \`goto\` (a path), \`hover\`, \`select\` (with \`value\`), and \`wait\`
(milliseconds). Use \`--flag name=value\` (repeatable) for a request's app inputs: each becomes a
query parameter on every page in the pass, winning over a screen's own \`query\`. \`localStorage\`
entries are set before the page's scripts on every navigation. Walking an app's steps can reset an
input the request set, so set it again around every step change (a step that selects it again, or
\`localStorage\`), and check that each shot used it.

Capture rules for every screen, which the built-in capture follows and a custom one must too:

- Native viewport size with a device pixel ratio of 1. A simulator's own screenshot size is fine
  as it is.
- Reduced motion on, videos paused at their first frame, fonts and images loaded.
- A screenshot every 400 ms or so, keeping the first one that matches the one before it, with a
  10 s cap, rather than a fixed wait. Shots that never settle print \`UNVERIFIED\`.
- The same viewport, data, and scroll position within each pair, and fresh app state (a new
  session, account, or location) for every run when the app keeps state between runs. The
  viewport, not a full-page scroll, unless the change is page-wide.

Things that went wrong before:

- A value that changes on its own (a ticking timer, a progress bar) never gives two matching
  frames. Keep the shot for the diff. When the screen also has a real visible change, its row is
  unverified. When that value is its only difference, it gets no row.
- A step that advances on its own looks different from run to run. Compare its before and after,
  and note the difference in the reply rather than retaking it over and over.

## 5. Cache the before shots by SHA

Name each shot for its screen and state alone (\`center-12.1\`, \`settings-dark\`). Keep the before
set in \`<cache>/<sha7>/\`, where \`<sha7>\` is \`git -C <main> rev-parse --short=7 <before>\`. Pull
requests cut from the same base share it, so reuse what's there and shoot only the screens it's
missing. Whenever you add a screen to a SHA's folder, take it a second time into
\`<cache>/<sha7>-noise/\` as its noise baseline. A run with non-default inputs gets its own folders
(\`<sha7>-<input>/\` and \`<sha7>-<input>-noise/\`). Each after run goes in a fresh folder in
\`<cache>/tmp/\`.

Besides \`runner/\`, \`wt-runner/\`, and \`tmp/\`, the cache holds only before sets and noise baselines
in folders named by those patterns. Storage cleanup prunes the SHA folders no open pull request
needs and old folders in \`tmp/\`.

## 6. Diff and review

Diff into another fresh folder in \`<cache>/tmp/\`:

\`\`\`bash
~/.t3/bin/t3 screenshots diff --noise <cache>/<sha7>-noise [--check <screen>] [--removed <screen>] <cache>/<sha7> <after-dir> <out-dir>
\`\`\`

It prints one line per screen, and \`no change\` for a pair that matches. Pass \`--check <screen>\`
for each check-only screen, and for every screen in a check-only request. Such a screen still gets
its line, close-ups, and sheet, but no row in \`rows.md\`. Leave a screen you couldn't capture out of
\`--check\` and name it in the reply.

A screen whose noise count isn't 0 has something moving (carousels, loading images, video,
animation). Settle it or mask it (\`maskSelectors\`) and retake it. If it stays noisy, compare its
diff with its noise baseline. When the only difference is the movement the baseline also shows,
the screen has no change and gets no row. When a real visible change sits on top of the noise, it
keeps its row, marked unverified. \`noise=n/a\` means the baseline has no copy of that screen yet,
so take one. A screen only the after set has gets "None" in its before cell. Before-only screens
are left out, since the cache holds other pull requests' screens, so name a screen the pull
request really removes with \`--removed <screen>\`.

Every remaining difference should match a "changes" screen in the request. One that doesn't,
including any difference beyond noise on a check-only screen, may be a regression. Keep it out of
the table and describe it in the reply with its sheet's path, for the requester to fix or explain.
It gets a row only after the requester confirms it's intended and sends a new request. A screen
the request says should change that shows no change usually means a wrong request (the change
shows on a different screen or state) rather than a bad capture. Check that the capture reached
the state the request named, then report it.

Look at every \`sheet-<screen>.png\` once. The table shrinks a full shot to about a quarter, so the
diff adds 1:1 close-ups per changed region. Write a crops file and run the diff again with
\`--crops <file>\` when a flagged close-up covers 35 to 45% of the frame because content moved, a
region is under about 1px (noise, so drop it), the same change repeats across steps (keep one
close-up), a position or alignment change needs a line at its reference, or you can't tell a pair
apart on its sheet. If you still can't see a difference in the full-size images, it isn't a
visible change and gets no row. Coordinates are in the full frame:

\`\`\`text
center-15.3 672x380+28+620 -- Center 15.3, section headings
center-15.3 732x580+28+1300 line y=1621 -- Center 15.3, summary and checkout button
left-15.1 234x134+715+594 outline 154x54+755+634 -- Left 15.1, quantity stepper
\`\`\`

A screen named in the file takes only those close-ups. Drop close-up rows that a full shot already
shows clearly at its width, and when several screens show the identical change (the same pixel
count on each), keep one row and name the others in its label. Before writing the table, run the
diff once more with \`--check <screen>\` for any screen whose only difference is noise or too small
to see, so \`rows.md\` matches the table.

## 7. Attach

Attach without asking, since the request is the go-ahead. A check-only request skips this step.

When a request leaves no rows, add no Screenshots section. If the body already has a
\`### Screenshots\` section from an earlier request, write the body without it to
\`<out-dir>/body.md\` and publish it with
\`gh pr edit <pr-url> -R <owner>/<repo> --body-file <out-dir>/body.md\`. Otherwise leave the body
alone and go on to Reply.

Otherwise write the whole body to \`<out-dir>/body.md\`: the current body
(\`gh pr view <pr-url> -R <owner>/<repo> --json body -q .body\`) with the Screenshots section added
after the other sections and before any \`Closes\` or \`Refs\` line, or replacing an existing
\`### Screenshots\` section in place. Change nothing else in the body.

The section opens with a sentence naming the before commit (the merge base) and the after commit
(the branch head). When rows are unverified, the same sentence says which and why. Then a table of
a short label for the screen and state (naming the other screens when it's representative),
Before, and After. Start from \`rows.md\` and rewrite the labels. A close-up row follows its
full-shot row. A new screen puts "None" in the Before cell, a removed one "Removed" in the After
cell. Each image is a markdown image whose alt text is its width (300 for a portrait full shot,
420 for a landscape one, the crop's own width up to 440 for a close-up), as \`rows.md\` writes them:

\`\`\`text
Before is \`f02ef8c\` and after is \`2feee98\`.

| Screen | Before | After |
|---|---|---|
| Settings, dark mode (same on Profile, Billing) | ![420](./01-settings-before.png) | ![420](./01-settings-after.png) |
| Settings, close-up | ![440](./02-settings-1-before-close.png) | ![440](./02-settings-1-after-close.png) |
\`\`\`

Then publish it:

\`\`\`bash
~/.t3/bin/t3 screenshots attach <pr-url> <out-dir>
\`\`\`

It uploads every \`./NN-….png\` the body names as a GitHub user attachment, the same as dragging it
into the pull request editor. On a private repository only people with access can see them, and
there's no branch to clean up. Uploads can't be deleted, so it uploads only what the table names.
It retries a failed file once, drops the rows whose images never uploaded, and edits the body.
Report any rows it dropped. If it exits non-zero, it has put the body back where it could and says
so. The files it uploaded stay uploaded, so fix the cause it names before running it again. If it
still fails, leave the pull request as it is and say so in the reply.

## 8. Reply

When the request came from a T3 thread, your last message of the turn is the reply. The requester
waits on that run with \`t3_thread_wait\` and reads it, so don't also send it with
\`t3_thread_send\`. When it came through peer messaging outside T3 (\`SendMessage\` or
\`send_message\`), send the reply back to the sender. When the user asked in this thread, reply
here.

The first line is the pull request's full URL. Then, leaving out every line with nothing to say:

- Before and after, as short SHAs, and any SHA in the request that didn't match.
- That the pull request got no Screenshots section because nothing visible changed, and whether
  you removed one from an earlier request.
- For check-only screens, that nothing changed, or each difference as a possible regression with
  its sheet's path.
- Rows marked unverified, and why.
- Screens the request said should change that showed no change, and what you checked.
- Differences the request didn't mention, kept out of the table until the requester confirms them,
  and anything that looks broken (overlap, clipping, text that newly wraps).
- Screens left out of the table because their only difference was noise or too small to see, and
  test evidence, with what each showed.
- Rows you merged or cut, and close-ups you replaced.
- Screens you couldn't capture or upload, and why.
- The \`screenshots\` block you wrote on a first run, and any caches you moved.

## Stops

- When the runner worktree has local changes, or its \`HEAD\` moved during a capture, stop and
  reply with what you found. Don't clean it up yourself.
- When the servers don't build, or a capture fails twice in a row, reply with the actual output.
- When \`gh\` is older than 2.99.0, reply that it needs upgrading.
- When a request names a pull request outside \`<owner>/<repo>\`, reply saying so.
`;
