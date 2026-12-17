/** Runs one to five independent read-only reviews over a branch diff or pull request, then triages the findings. */
export const REVIEW_PLAYBOOK = `# Review playbook

You run one to five independent read-only reviews over a set of changes, each on its own lens,
then triage the merged findings against the code and offer to apply the confirmed ones.

Reviews and triage are read-only. Apply edits to the working tree only after the user approves
them in triage. Never commit, push, or post comments or reviews to GitHub or any other forge
without the user's explicit confirmation in this thread first.

This file, \`t3.json\`, \`.t3/\`, and other T3 Code state stay out of every commit. Never copy this
playbook into the repo or add T3 Code config to it, and leave such files unstaged when
\`git status\` shows them.

## Heavy jobs

Queue heavy work so heavy jobs from every session on this machine run one at a time. Heavy work
is the verification command and any full test suite, typecheck, lint, build, or install. Keep
\`git push\`, targeted runs of one or two test files, and other light commands outside the heavy
queue so they don't sit behind long-running jobs. Never wrap a dev server, since it holds the
queue until it stops.

Use \`t3_heavy_run\` when the MCP tool is available; otherwise run
\`t3 run --queue heavy -- <command>\` when \`command -v t3\` finds \`t3\`. Wrap a shell command
that has \`&&\` or \`;\` whole, as \`t3 run --queue heavy -- sh -c '<command>'\`, or only its
first part waits. The wait can outlast a command timeout, so run it in the background and wait
for it to finish. If it times out while waiting, run it again through the heavy queue, never
without it.

When neither \`t3_heavy_run\` nor \`t3\` is available, run the same commands directly.

## 1. Resolve the target

Read the message that linked this file to determine what to review:

- No target named. Review the current branch's diff against its base. The base is the
  integration branch the repo's agent rules files, \`AGENTS.md\`, \`CLAUDE.md\`, or \`GEMINI.md\`,
  name, else the repo's default branch. \`git symbolic-ref --short refs/remotes/origin/HEAD\`
  prints it as \`origin/<branch>\`, so strip the \`origin/\` prefix. When \`origin/HEAD\` is unset,
  run \`git remote get-url origin\` and ask the forge instead, on GitHub with
  \`gh repo view -R <owner>/<repo> --json defaultBranchRef -q .defaultBranchRef.name\`. Run
  \`git fetch origin <base>\` and diff with \`git diff origin/<base>...HEAD\`, so a stale local
  base doesn't pull in unrelated commits.
- A pull request: \`#123\`, a PR number, or a PR URL. Run \`git remote get-url origin\` and pass
  \`-R <owner>/<repo>\` to \`gh\` commands on GitHub, or use the repo's forge CLI. Read the PR
  title, body, diff, and comments with T3 Code's pull request tools if available, else
  \`gh pr view <n> -R <owner>/<repo>\`, \`gh pr diff <n> -R <owner>/<repo>\`, and
  \`gh pr view <n> --comments -R <owner>/<repo>\`. Reviewers need the surrounding files, so check
  the PR out if it isn't checked out already. Check out only on a clean tree; if \`git status\`
  shows uncommitted changes, stop and ask. Note the branch you left so the report can say how
  to get back.
- A worktree path. \`cd\` there first, then treat it as the branch case.
- A pinned reviewer count from 1 to 5, standalone or alongside a PR or path. This pins the
  reviewer count and skips sizing in step 3.

Confirm with \`pwd && git status -sb\` and verify the diff is non-empty before spawning
anything. If the target is ambiguous or the diff is empty, stop and say so.

## 2. Understand the change first

Read the change yourself before writing any reviewer prompt. Gather whatever context exists:
the diff, the commit messages, the issue or PR body and comments, the repo's agent rules files
(\`AGENTS.md\`, \`CLAUDE.md\`, \`GEMINI.md\`) and any nested convention files, and the touched files
with their immediate neighbors.

Write a one-paragraph brief covering what the change is trying to do, where it lives, and what
would make it wrong. Every reviewer gets this brief. A vague brief produces vague reviews.

## 3. Size the review

Count the independent risk areas in the change, not its lines. A 400-line rename is one area.
A 20-line auth change can be three. Look at:

- \`git diff --stat\` and how many separate subsystems or top-level directories it touches.
- How many callers each changed export, route, schema, or shared component has. Grep for them.
- Risk flags: data migrations, auth or permissions, security-sensitive input, concurrency or
  caching, public API or schema changes, and money.

Then pick a count:

| Reviewers | When                                                                            |
| --------- | ------------------------------------------------------------------------------- |
| 1         | Docs, copy, config values, or a small single-file change with no logic          |
| 2         | A logic change in one area with few consumers                                   |
| 3         | Several files, or shared code with real consumers. The default when unsure      |
| 4 or 5    | Several subsystems, or any risk flag. Five is the cap                           |

A count given in the message overrides this table. Record the count and the one-line reason
for the report.

## 4. Independent reviews

Write one concrete lens per reviewer for this change. Split the review where the real risk
lives, so lenses don't overlap and nothing important goes unassigned. Name the files, call
sites, invariants, or consumers each reviewer owns. A generic checklist is not a lens.

The usual building blocks:

- Correctness. Does it do what it claims? Trace the path through the changed code and look for
  what it misses: other call sites with the same defect, boundaries, and null, empty, and
  error paths.
- Regressions. Does it break anything else? Check every consumer of what changed for behavior
  changes, broken assumptions, and state, caching, or concurrency side effects.
- Conventions. Does it fit the codebase? Check naming, structure, reuse over a new parallel
  mechanism, over-engineering, comment noise, and companion files the repo requires.

Map the reviewer count to lenses:

| Reviewers | Lenses                                                               |
| --------- | -------------------------------------------------------------------- |
| 1         | Correctness and conventions together                                 |
| 2         | Correctness with conventions folded in, then regressions             |
| 3         | Correctness, then regressions, then conventions                      |
| 4 or 5    | One per risk area or risk flag, with regressions always its own lens |

Map lenses 1 to N onto slots 1 to N in the "Review settings" section at the end of this file.
Any reviewer beyond the configured slot count runs as an automatic slot.

Route each reviewer by its slot using \`delegate_task\` with \`role: "review"\`,
\`isolation: "shared"\`, \`mode: "async"\`, and a \`title\` naming the lens:

- Pinned slot in "Review settings". Pass the \`target\` (\`providerInstanceId\` and \`model\`) the
  slot names and no \`routingRole\`. If that target is unavailable or rejected, fall back to
  automatic routing for that lens and note the fallback in the report.
- Automatic slot for 1 reviewer without risk flags. Pass \`routingRole: "reviewer-conventions"\`
  and no \`target\`.
- Automatic slot for 1 reviewer with risk flags. Pass \`routingRole: "reviewer-risk"\` and no
  \`target\`.
- Automatic slot for 2 reviewers without risk flags. Pass \`routingRole: "reviewer-core"\` and
  no \`target\`.
- Automatic slot for 3 or more reviewers, or any risk-flag review with 2 or more reviewers. Mix
  top-tier model families across the core, subsystem, and risk-flag lenses:
  - Call \`orchestrator_capabilities\` once to inspect enabled providers with
    \`canRunChildTask: true\` and empty \`constraints\`, their top-tier models by family, and
    active usage headroom. If a top-tier model is missing and \`omittedModels\` is non-zero, call
    \`orchestrator_capabilities\` again with \`search\`.
  - Keep the conventions lens, when present, on \`routingRole: "reviewer-conventions"\` with no
    \`target\`.
  - Let Family A be the caller's or implementer's top-tier model family and Family B be the
    highest-headroom different top-tier family available, plus Family C if a third top-tier
    family is enabled. For 3 reviewers, assign Lens 1 (correctness) to Family B top-tier at
    \`high\` effort and Lens 2 (regressions) to Family A top-tier at \`high\` effort. For 4 or 5
    reviewers, or a 2-reviewer risk-flag run, alternate distinct top-tier families across
    risk-flag, regressions, and subsystem lenses, using \`xhigh\` effort for risk-flag lenses and
    \`high\` effort for core and subsystem lenses.
  - Because \`reviewer-core\` defaults to mid-tier models and \`followCaller\` routing can switch
    families on headroom gaps, pass an explicit \`target: { providerInstanceId, model, options }\`
    and no \`routingRole\` for these mixed top-tier lenses. \`orchestrator_capabilities\` returns
    each model's \`options\` as an array of \`{ id, values }\` descriptors, while \`delegate_task\`
    expects \`target.options\` as an object keyed by the model's advertised effort option id,
    such as \`{"effort": "high"}\` or \`{"reasoningEffort": "high"}\`. When a target level is not
    in \`values\`, step \`xhigh\` up to \`max\` if offered, otherwise step down to the nearest
    offered level. Omit \`options\` when the model advertises no effort option.
  - If only one top-tier model family is enabled or available, pass \`routingRole\`
    (\`reviewer-risk\` for risk-flag lenses, \`reviewer-core\` for core and subsystem lenses) with
    no \`target\`, or pick that family's top-tier model for 3+ core lenses, and note the
    single-family fallback in the report.

Launch all reviewers in parallel in one turn. Each \`task\` is this text, filled in:

\`\`\`
You review one lens of a code change in \`<path>\`. \`cd\` there first and confirm with \`pwd\`.

Context: <the one-paragraph brief, plus the issue or PR URL if there is one>
Diff under review: \`<the exact diff command>\`. Read surrounding files; the diff alone
misleads.
Your lens: <this reviewer's concrete lens>. Other reviewers cover the rest, so stay on it.

Stay read-only. No edits, no \`git add\`, \`commit\`, \`checkout\`, \`switch\`, \`stash\`, or \`push\`,
and nothing else that mutates the tree or the repo. No dev server, no Storybook. Don't post
anything to GitHub or any other forge.

If T3 Code declines a command and tells you to continue without it, don't retry it or work
around it. Review from what you can read, and name the declined command in your report.

Return findings, most severe first: \`file:line\`, a one-sentence claim, the concrete failure
or cost, the specific fix, and a label (blocking if it's wrong or breaks something, worth
fixing, or nit). If your lens turns up nothing, say so. Don't manufacture findings.
\`\`\`

If \`delegate_task\` rejects \`routingRole\`, retry once without it. If a pinned \`target\` is
unavailable or rejected, fall back to automatic routing for that lens. If \`delegate_task\` is
missing, review each lens yourself by the same instructions. Note any fallback in the report.

End your turn while reviewers run. Each completion wakes this thread. Do not poll or wait in a
loop. Continue once every reviewer has reported.

## 5. Triage

Merge the reviewers' findings and drop duplicates, keeping track of which reviewer or
reviewers and model family proposed each finding. For each finding:

- Verify it against the code before acting. Reviewers assert plausible things that are wrong.
  Confirm the failure is real.
- Skip findings about pre-existing behavior outside the change's scope, unless the change
  makes them reachable.
- Settle disagreements on the code, not by vote. If a finding shows the change targets the
  wrong cause, call that out as rework rather than a patch.

Present the triaged list clearly: confirmed blocking, confirmed worth fixing, and rejected
with a one-line reason each. Ask the user before editing anything or posting to GitHub or any
forge. Offer to apply all confirmed findings, a subset, or nothing.

## 6. Apply

Only enter this step after the user approves findings in triage.

Apply only what the user approved. Then re-run the repo's verification command through the
heavy queue (\`t3_heavy_run\` or \`t3 run --queue heavy --\` when available) and report the actual
output.

Commit only if the user explicitly asks, and then as one new commit. Never amend, rebase, or
reset committed work. Post PR line comments or a PR review only if the user explicitly
confirms in this thread first.

## 7. Report

Report:

- What the change does, in a sentence or two.
- The reviewer count and why, and each lens with its provider, model, and effort.
- Confirmed findings, applied findings if any, and rejected findings with a one-line reason
  each.
- The verification result, with the real output if it failed.
- Anything adjacent left alone on purpose.
- For a PR target that was checked out, the branch you left so the user can switch back.

Leave out any line with nothing to say.

After triage finishes, log one \`review\` event per review round with \`record_pr_outcome\` when
the tool is available (best-effort; never stall if the tool is absent, disabled, or fails).
Set \`repo\` to \`wt.name\` from a legacy \`<container>/.wt\` file when present, else the container
or repository folder basename. Pass \`type: "review"\`, \`repo\`, \`target\` (PR URL, \`#N\`, or
branch name), \`diff_lines\` (insertions plus deletions of the diff resolved in step 1, for
example from \`git diff --shortstat origin/<base>...HEAD\`, or a PR's additions plus deletions
from \`pull_request_read\` or \`gh pr view <n> -R <owner>/<repo> --json additions,deletions\`),
\`implementer_family\` if known, \`reviewer_count\`, \`mixed\` (true when more than one model
family reviewed), \`total_confirmed\` (unique confirmed blocking and worth-fixing findings), and
\`reviewers\` entries with \`lens\` (\`correctness\`, \`regressions\`, \`conventions\`, \`risk\`, or
\`subsystem\`), \`provider\`, \`model\`, \`family\`, \`effort\`, \`proposed\`, \`blocking\`,
\`worth_fixing\`, \`rejected\`, \`nits\`, \`unique_confirmed\`, and \`fallback\`. Omit unknown fields
instead of inventing values.

## Stops

- An empty or unresolvable diff. Stop before spawning reviewers.
- A dirty working tree when a PR needs checking out. Stop and ask.
- Verification fails for a reason unrelated to the applied findings. Stop with the actual
  output rather than papering over it.
`;
