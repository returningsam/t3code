const {
  workflow,
  step,
  agent,
  ask,
  wait,
  title,
  tags,
  subject,
  stop,
  invoke,
  within,
  store,
  signalAll,
  issues,
  pullRequests,
  playbooks,
  prOutcomes,
} = T3;

const DEFAULT_CONCURRENCY = 3;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 10;
const DEFAULT_MAX_FIX_ROUNDS = 2;
const MIN_MAX_FIX_ROUNDS = 0;
const MAX_MAX_FIX_ROUNDS = 10;

const EffortLevel = Schema.Literals(["medium", "high", "xhigh"]);
type EffortLevel = typeof EffortLevel.Type;

const PlannedPr = Schema.Struct({
  key: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  issues: Schema.Array(Schema.String),
  trailer: Schema.String,
  touches: Schema.String,
  baseBranch: Schema.String,
  dependsOn: Schema.Array(Schema.String),
  effort: EffortLevel,
  inScope: Schema.String,
  outOfScope: Schema.String,
  settled: Schema.String,
  verificationCommand: Schema.String,
  notes: Schema.String,
});
type PlannedPr = typeof PlannedPr.Type;

const CoordinatePlan = Schema.Struct({
  repo: Schema.String,
  defaultBaseBranch: Schema.String,
  summary: Schema.String,
  prs: Schema.Array(PlannedPr),
  nonPrItems: Schema.Array(Schema.String),
});
type CoordinatePlan = typeof CoordinatePlan.Type;

const CoordinatePayload = Schema.Struct({
  project: Schema.String,
  request: Schema.String,
  concurrency: Schema.optional(Schema.Number),
  maxFixRounds: Schema.optional(Schema.Number),
  baseBranch: Schema.optional(Schema.String),
});

const PrDependencyEdge = Schema.Struct({
  key: Schema.String,
  dependsOn: Schema.Array(Schema.String),
});

const CoordinatePrPayload = Schema.Struct({
  parentRunId: Schema.String,
  project: Schema.String,
  repo: Schema.String,
  defaultBaseBranch: Schema.String,
  concurrency: Schema.Number,
  maxFixRounds: Schema.Number,
  pr: PlannedPr,
  planDependencies: Schema.optional(Schema.Array(PrDependencyEdge)),
});

const PrState = Schema.Struct({
  status: Schema.Literals(["pending", "opened", "merged", "dropped"]),
  prUrl: Schema.optional(Schema.String),
  headBranch: Schema.optional(Schema.String),
  baseBranch: Schema.optional(Schema.String),
});
type PrState = typeof PrState.Type;

const RelayedChoice = Schema.Struct({
  value: Schema.String,
  description: Schema.optional(Schema.String),
  requireReason: Schema.optional(Schema.Boolean),
});

const RelayedLink = Schema.Struct({
  label: Schema.String,
  url: Schema.String,
});

const RelayedQuestion = Schema.Struct({
  title: Schema.String,
  context: Schema.String,
  recommendation: Schema.optional(Schema.String),
  choices: Schema.Array(RelayedChoice),
  links: Schema.optional(Schema.Array(RelayedLink)),
});
type RelayedQuestion = typeof RelayedQuestion.Type;

const ReviewerOutcome = Schema.Struct({
  lens: Schema.optional(Schema.String),
  provider: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  family: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
  proposed: Schema.optional(Schema.Number),
  blocking: Schema.optional(Schema.Number),
  worth_fixing: Schema.optional(Schema.Number),
  rejected: Schema.optional(Schema.Number),
  nits: Schema.optional(Schema.Number),
  unique_confirmed: Schema.optional(Schema.Number),
  fallback: Schema.optional(Schema.String),
});

const ReviewSummary = Schema.Struct({
  target: Schema.optional(Schema.String),
  implementer_family: Schema.optional(Schema.String),
  diff_lines: Schema.optional(Schema.Number),
  reviewer_count: Schema.optional(Schema.Number),
  mixed: Schema.optional(Schema.Boolean),
  total_confirmed: Schema.optional(Schema.Number),
  blocking_applied: Schema.optional(Schema.Number),
  worth_fixing_applied: Schema.optional(Schema.Number),
  reviewers: Schema.optional(Schema.Array(ReviewerOutcome)),
  harness_fallbacks: Schema.optional(Schema.Array(Schema.String)),
});
type ReviewSummary = typeof ReviewSummary.Type;

const PrTurnOutcome = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("opened"),
    prUrl: Schema.String,
    headBranch: Schema.String,
    baseBranch: Schema.String,
    summary: Schema.String,
    review: Schema.optional(ReviewSummary),
  }),
  Schema.Struct({
    status: Schema.Literal("question"),
    question: RelayedQuestion,
    summary: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("stopped"),
    summary: Schema.String,
  }),
]);

const PrFollowUpOutcome = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("updated"),
    summary: Schema.String,
    headBranch: Schema.optional(Schema.String),
    baseBranch: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literal("question"),
    question: RelayedQuestion,
    summary: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("stopped"),
    summary: Schema.String,
  }),
]);

const RepoContext = Schema.Struct({
  issues: Schema.Array(
    Schema.Struct({
      displayKey: Schema.String,
      title: Schema.String,
      url: Schema.String,
    }),
  ),
  pullRequests: Schema.Array(
    Schema.Struct({
      number: Schema.Number,
      title: Schema.String,
      url: Schema.String,
      headBranch: Schema.String,
      baseBranch: Schema.String,
      isDraft: Schema.Boolean,
    }),
  ),
});
type RepoContext = typeof RepoContext.Type;

const PreparedPlaybook = Schema.Struct({
  prompt: Schema.String,
});

const LivePrDetail = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["open", "closed", "merged"]),
  isDraft: Schema.Boolean,
  mergeability: Schema.Literals(["mergeable", "conflicting", "unknown"]),
  headBranch: Schema.String,
  baseBranch: Schema.String,
  headSha: Schema.optional(Schema.String),
  checksStatus: Schema.Literals(["passing", "failing", "pending", "none"]),
  failingChecks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.String,
      description: Schema.NullOr(Schema.String),
      url: Schema.NullOr(Schema.String),
    }),
  ),
});
type LivePrDetail = typeof LivePrDetail.Type;

const PrRunResult = Schema.Struct({
  key: Schema.String,
  status: Schema.Literals(["merged", "dropped"]),
  prUrl: Schema.optional(Schema.String),
  fixRounds: Schema.Number,
});

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function isHttpUrl(url: string): boolean {
  const parsed = URL.parse(url.trim());
  return parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:");
}

function validLinks(
  links: ReadonlyArray<{ readonly label: string; readonly url: string }>,
): Array<{ readonly label: string; readonly url: string }> {
  const seen = new Set<string>();
  const kept: Array<{ readonly label: string; readonly url: string }> = [];
  for (const link of links) {
    const label = link.label.trim();
    const url = link.url.trim();
    if (!label || !isHttpUrl(url) || seen.has(url)) continue;
    seen.add(url);
    kept.push({ label, url });
  }
  return kept;
}

function compactText(text: string, maxLength: number): string {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length <= maxLength ? line : `${line.slice(0, maxLength - 1)}…`;
}

function clipName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed.slice(0, 200);
}

function nonNegativeInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

const DepStateEntry = Schema.Struct({
  key: Schema.String,
  state: Schema.NullOr(PrState),
});

const PR_KEY_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;

function normalizeBranchName(raw: string): string {
  return raw.trim().replace(/^origin\//, "");
}

function isRateLimitReason(reason: string): boolean {
  return /usage floor|rate[- ]?limit|quota/i.test(reason);
}

function escapeTableCell(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\r?\n/g, " ").trim();
}

function prStateKey(parentRunId: string, prKey: string): string {
  return `coordinate/${parentRunId}/pr/${prKey}`;
}

function prChannel(parentRunId: string, prKey: string): string {
  return `coordinate:${parentRunId}:pr:${prKey}`;
}

function activePool(parentRunId: string): string {
  return `coordinate:${parentRunId}:active`;
}

function routingRoleForEffort(
  effort: EffortLevel,
): "implementer-medium" | "implementer-high" | "implementer-xhigh" {
  switch (effort) {
    case "medium":
      return "implementer-medium";
    case "xhigh":
      return "implementer-xhigh";
    default:
      return "implementer-high";
  }
}

function normalizeAndValidatePlan(
  plan: CoordinatePlan,
  baseBranchOverride: string | undefined,
):
  | { readonly ok: true; readonly plan: CoordinatePlan }
  | { readonly ok: false; readonly error: string } {
  if (plan.prs.length === 0) {
    return {
      ok: false,
      error:
        "The plan contains zero PRs. Produce at least one PR, or explain why nothing can be changed in a PR.",
    };
  }
  const normalizedDefaultBase = baseBranchOverride
    ? normalizeBranchName(baseBranchOverride)
    : normalizeBranchName(plan.defaultBaseBranch);
  if (!normalizedDefaultBase) {
    return { ok: false, error: "defaultBaseBranch must be a non-empty branch name." };
  }
  const normalizedPrs: Array<PlannedPr> = [];
  const byKey = new Map<string, PlannedPr>();
  for (const pr of plan.prs) {
    const key = pr.key.trim();
    if (!PR_KEY_PATTERN.test(key)) {
      return {
        ok: false,
        error: `Invalid PR key "${pr.key}". Use 1 to 32 letters, digits, dots, dashes, or underscores such as P1 or P2.`,
      };
    }
    if (byKey.has(key)) {
      return {
        ok: false,
        error: `Duplicate PR key "${key}". Every planned PR must have a unique key.`,
      };
    }
    const seenDeps = new Set<string>();
    const normalizedDeps: Array<string> = [];
    for (const rawDep of pr.dependsOn) {
      const dep = rawDep.trim();
      if (!dep || seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      normalizedDeps.push(dep);
    }
    const normalizedPr: PlannedPr = {
      ...pr,
      key,
      baseBranch: normalizeBranchName(pr.baseBranch),
      dependsOn: normalizedDeps,
    };
    byKey.set(key, normalizedPr);
    normalizedPrs.push(normalizedPr);
  }
  for (const pr of normalizedPrs) {
    for (const dep of pr.dependsOn) {
      if (dep === pr.key) {
        return { ok: false, error: `PR ${pr.key} cannot depend on itself.` };
      }
      if (!byKey.has(dep)) {
        return { ok: false, error: `PR ${pr.key} depends on unknown PR key "${dep}".` };
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string, trail: ReadonlyArray<string>): string | null => {
    if (visited.has(key)) return null;
    if (visiting.has(key)) return `Dependency cycle detected: ${[...trail, key].join(" -> ")}.`;
    visiting.add(key);
    const pr = byKey.get(key);
    for (const dep of pr?.dependsOn ?? []) {
      const cycle = visit(dep, [...trail, key]);
      if (cycle !== null) return cycle;
    }
    visiting.delete(key);
    visited.add(key);
    return null;
  };
  for (const pr of normalizedPrs) {
    const cycle = visit(pr.key, []);
    if (cycle !== null) return { ok: false, error: cycle };
  }
  return {
    ok: true,
    plan: {
      ...plan,
      repo: plan.repo.trim(),
      defaultBaseBranch: normalizedDefaultBase,
      prs: normalizedPrs,
    },
  };
}

function ancestorsOf(
  key: string,
  edges: ReadonlyArray<typeof PrDependencyEdge.Type>,
): ReadonlySet<string> {
  const map = new Map<string, ReadonlyArray<string>>(
    edges.map((edge) => [edge.key, edge.dependsOn]),
  );
  const visited = new Set<string>();
  const stack = [...(map.get(key) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (visited.has(next)) continue;
    visited.add(next);
    for (const parent of map.get(next) ?? []) {
      if (!visited.has(parent)) stack.push(parent);
    }
  }
  return visited;
}

function formatPlanMarkdown(
  plan: CoordinatePlan,
  concurrency: number,
  maxFixRounds: number,
): string {
  const lines: Array<string> = [];
  if (plan.summary.trim()) {
    lines.push(plan.summary.trim(), "");
  }
  lines.push(
    `**Repository:** ${plan.repo}  `,
    `**Default base:** \`${plan.defaultBaseBranch}\`  `,
    `**Concurrency:** ${concurrency} active PR thread${concurrency === 1 ? "" : "s"}  `,
    `**Automatic fix rounds:** up to ${maxFixRounds} per PR`,
    "",
    "| PR | Title | Issues | Touches | Base | Depends on | Effort | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const pr of plan.prs) {
    const issuesCell = pr.trailer.trim() || pr.issues.join(", ");
    const baseCell = pr.baseBranch.trim() || plan.defaultBaseBranch;
    const depsCell = pr.dependsOn.join(", ");
    lines.push(
      `| ${escapeTableCell(pr.key)} | ${escapeTableCell(pr.title)} | ${escapeTableCell(issuesCell)} | ${escapeTableCell(pr.touches)} | ${escapeTableCell(baseCell)} | ${escapeTableCell(depsCell)} | ${escapeTableCell(pr.effort)} | ${escapeTableCell(pr.notes)} |`,
    );
  }
  if (plan.nonPrItems.length > 0) {
    lines.push("", "**Cannot be done in a PR:**");
    for (const item of plan.nonPrItems) {
      lines.push(`- ${item}`);
    }
  }
  return lines.join("\n");
}

function formatQuestionBody(input: {
  readonly pr: PlannedPr;
  readonly prUrl?: string | undefined;
  readonly unblocks: string;
  readonly question: RelayedQuestion;
}): string {
  const lines: Array<string> = [
    `**PR:** ${input.pr.key}: ${input.pr.title}`,
    `**What this unblocks:** ${input.unblocks}`,
  ];
  if (input.prUrl) lines.push(`**Pull request:** ${input.prUrl}`);
  if (input.pr.issues.length > 0) lines.push(`**Issues:** ${input.pr.issues.join(", ")}`);
  lines.push("", input.question.context.trim());
  if (input.question.recommendation?.trim()) {
    lines.push("", `**Recommendation:** ${input.question.recommendation.trim()}`);
  }
  return lines.join("\n");
}

function sanitizeRelayedChoices(
  raw: ReadonlyArray<{
    readonly value: string;
    readonly description?: string | undefined;
    readonly requireReason?: boolean | undefined;
  }>,
): Array<{
  readonly value: string;
  readonly description?: string;
  readonly requireReason?: boolean;
}> {
  const seen = new Set<string>();
  const choices: Array<{
    readonly value: string;
    readonly description?: string;
    readonly requireReason?: boolean;
  }> = [];
  for (const choice of raw) {
    const value = choice.value.trim();
    if (!value || seen.has(value) || value === "other" || value === "drop") continue;
    seen.add(value);
    choices.push({
      value,
      ...(choice.description?.trim() ? { description: choice.description.trim() } : {}),
      ...(choice.requireReason === true ? { requireReason: true } : {}),
    });
  }
  choices.push({ value: "other", description: "Answer in Reason", requireReason: true });
  choices.push({ value: "drop", description: "Drop this PR" });
  return choices;
}

function buildPlannerBrief(input: {
  readonly request: string;
  readonly baseBranchOverride: string | undefined;
  readonly context: RepoContext | undefined;
}): string {
  const sections: Array<string> = [
    "You are planning a coordinated batch of pull requests for this repository. Stay strictly read-only: do not edit files, commit, push, or post to the forge.",
    "",
    `User request:\n${input.request}`,
  ];
  if (input.baseBranchOverride) {
    sections.push("", `Requested base branch: ${input.baseBranchOverride}`);
  }
  if (input.context && input.context.issues.length > 0) {
    sections.push(
      "",
      "Open issues (for overlap checks):",
      ...input.context.issues
        .slice(0, 30)
        .map((issue) => `- ${issue.displayKey}: ${issue.title} (${issue.url})`),
    );
  }
  if (input.context && input.context.pullRequests.length > 0) {
    sections.push(
      "",
      "Open pull requests (for overlap and stacking checks):",
      ...input.context.pullRequests
        .slice(0, 30)
        .map(
          (pr) =>
            `- #${pr.number} [${pr.headBranch} -> ${pr.baseBranch}${pr.isDraft ? ", draft" : ""}]: ${pr.title} (${pr.url})`,
        ),
    );
  }
  sections.push(
    "",
    "Planning rules:",
    "- Read the repository's agent rules files (AGENTS.md, CLAUDE.md, GEMINI.md) and inspect the code touched by the request.",
    "- Read any referenced issues and their comments before deciding boundaries.",
    "- Default to one PR per issue. Combine small overlapping issues, split separable or partly blocked work, and stack B on A (by listing A's key in B's dependsOn) when B needs A's code.",
    "- Assign each PR a sequential key (P1, P2, ...).",
    "- Pick effort per PR: medium (docs, copy, config, or small known change), high (traced bug or multi-file feature, the default), or xhigh (unknown cause or risky area such as auth, migrations, concurrency, contracts, or billing).",
    "- Set defaultBaseBranch to the requested base branch, or the integration branch named in repo rules, or the repository default branch.",
    "- Set repo to owner/repo from git remote origin if available, otherwise the repository folder name.",
    "- List any parts of the request that cannot be done in a PR under nonPrItems.",
    "- Do not invent branch names. T3 Code names each worktree branch and the PR thread renames it before pushing.",
    "- Call `t3_submit_output` with the final plan matching the required schema.",
  );
  return sections.join("\n");
}

function buildPrBrief(input: {
  readonly playbookPrompt: string;
  readonly repo: string;
  readonly pr: PlannedPr;
  readonly startBase: string;
  readonly prBase: string;
  readonly stackedOn:
    | { readonly key: string; readonly headBranch: string; readonly prUrl?: string | undefined }
    | undefined;
}): string {
  const { pr } = input;
  const lines: Array<string> = [
    `${input.playbookPrompt.trim()}`,
    "",
    `Coordinated PR run for ${input.repo}. Your key is ${pr.key}.`,
    `Task: ${pr.title}`,
    `Summary: ${pr.summary}`,
    `Start from: origin/${input.startBase}`,
    `PR base: ${input.prBase}`,
  ];
  if (input.stackedOn) {
    lines.push(
      `Stack notice: This PR stacks on ${input.stackedOn.key} (branch ${input.stackedOn.headBranch}${input.stackedOn.prUrl ? `, ${input.stackedOn.prUrl}` : ""}). Open this PR targeting ${input.prBase} and note in the PR body that it builds on ${input.stackedOn.headBranch}.`,
    );
  }
  if (pr.issues.length > 0) lines.push(`Issues: ${pr.issues.join(", ")}`);
  if (pr.trailer.trim()) lines.push(`Trailer: ${pr.trailer.trim()}`);
  if (pr.touches.trim()) lines.push(`Touches: ${pr.touches.trim()}`);
  if (pr.inScope.trim()) lines.push(`In scope: ${pr.inScope.trim()}`);
  if (pr.outOfScope.trim()) lines.push(`Out of scope: ${pr.outOfScope.trim()}`);
  if (pr.settled.trim()) lines.push(`Settled decisions: ${pr.settled.trim()}`);
  if (pr.verificationCommand.trim()) {
    lines.push(`Verification command: ${pr.verificationCommand.trim()}`);
  }
  if (pr.notes.trim()) lines.push(`Notes: ${pr.notes.trim()}`);
  lines.push(
    "",
    "Coordinated workflow rules:",
    "- Open the PR as a DRAFT (`draft: true` on `pull_request_create`, or `--draft` on `gh pr create`). Never mark the PR ready for review and never merge it; Coordinate asks the user before marking ready.",
    "- While waiting for delegated subagents (implementer or reviewers) to finish, end your turn without calling `t3_submit_output`, then continue when they report back.",
    "- Never commit `.t3/`, `t3.json` changes you were not asked to make, or any playbook or T3 state files.",
    "- Never post issue comments, edit or close issues, or move GitHub project boards.",
    "- Do not take screenshots; screenshots are out of scope for this workflow.",
    '- If you hit a decision that requires the user (scope growth, multiple viable approaches, branching/conflict choices, unspecified user-visible behavior, or newly needed risky areas like schemas, migrations, auth, or public APIs), do NOT guess and do NOT wait forever. Call `t3_submit_output` with `{ status: "question", question: { title, context, recommendation, choices, links }, summary }` so Coordinate can ask the user and resume this thread with their answer.',
    '- After running your Implement playbook\'s reviews, applying confirmed blocking and worth-fixing findings, verifying, pushing, and opening the draft PR, call `t3_submit_output` with `{ status: "opened", prUrl, headBranch, baseBranch, summary, review }`. Include review counts and reviewer summaries in `review` when available.',
    '- If you cannot proceed and must stop without opening a PR, call `t3_submit_output` with `{ status: "stopped", summary }` explaining why.',
  );
  return lines.join("\n");
}

function summarizeLivePr(detail: {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly mergeability: "mergeable" | "conflicting" | "unknown";
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha?: string | undefined;
  readonly checks: ReadonlyArray<{
    readonly name: string;
    readonly status: string;
    readonly description: string | null;
    readonly url: string | null;
    readonly required?: boolean | undefined;
    readonly placeholder?: boolean | undefined;
  }>;
}): LivePrDetail {
  const listed = detail.checks.filter((check) => check.placeholder !== true);
  const counted = listed.some((check) => check.required === true)
    ? listed.filter((check) => check.required === true)
    : listed;
  const failing = counted.filter(
    (check) =>
      check.status === "failure" ||
      check.status === "cancelled" ||
      check.status === "action-required",
  );
  const pending = counted.some((check) => check.status === "pending");
  const checksStatus =
    counted.length === 0
      ? ("none" as const)
      : pending
        ? ("pending" as const)
        : failing.length > 0
          ? ("failing" as const)
          : ("passing" as const);
  return {
    number: detail.number,
    title: detail.title,
    url: detail.url,
    state: detail.state,
    isDraft: detail.isDraft,
    mergeability: detail.mergeability,
    headBranch: detail.headBranch,
    baseBranch: detail.baseBranch,
    ...(detail.headSha === undefined ? {} : { headSha: detail.headSha }),
    checksStatus,
    failingChecks: failing.map((check) => ({
      name: check.name,
      status: check.status,
      description: check.description,
      url: check.url,
    })),
  };
}

function buildFixRoundBrief(input: {
  readonly pr: PlannedPr;
  readonly prUrl: string;
  readonly detail: LivePrDetail;
  readonly fixRound: number;
  readonly userNotes?: string | undefined;
}): string {
  const lines: Array<string> = [
    `Fix round ${input.fixRound} for ${input.pr.key} (${input.prUrl}).`,
  ];
  if (input.detail.mergeability === "conflicting") {
    lines.push(
      `The pull request has a merge conflict against origin/${input.detail.baseBranch}. Fetch origin/${input.detail.baseBranch}, merge it into your branch (never rewrite or force-push committed history), and resolve the conflict.`,
    );
  }
  if (input.detail.failingChecks.length > 0) {
    lines.push("Failing checks:");
    for (const check of input.detail.failingChecks) {
      lines.push(
        `- ${check.name} (${check.status})${check.description ? `: ${check.description}` : ""}${check.url ? ` [${check.url}]` : ""}`,
      );
    }
    lines.push("Inspect and fix only the failures caused by this PR.");
  }
  if (input.userNotes?.trim()) {
    lines.push("", `User guidance: ${input.userNotes.trim()}`);
  }
  lines.push(
    "",
    'Run verification, commit a new commit (never amend or force-push), push to your branch, and call `t3_submit_output` with `{ status: "updated", summary }`.',
    "While waiting on any delegated subagent, end your turn without calling `t3_submit_output` and continue when it reports.",
    'If resolving this requires a product, scope, or branching decision, or the failure is unrelated to this PR, submit `{ status: "question", question: { title, context, recommendation, choices, links }, summary }` instead.',
  );
  return lines.join("\n");
}

function opt<K extends string, V>(key: K, value: V | undefined): { readonly [P in K]?: V } {
  return value === undefined ? {} : ({ [key]: value } as { readonly [P in K]: V });
}

function prStateToJson(state: PrState): { readonly [key: string]: string } {
  const out: Record<string, string> = { status: state.status };
  if (state.prUrl !== undefined) out.prUrl = state.prUrl;
  if (state.headBranch !== undefined) out.headBranch = state.headBranch;
  if (state.baseBranch !== undefined) out.baseBranch = state.baseBranch;
  return out;
}

function buildReviewRecord(repo: string, prUrl: string, review: ReviewSummary) {
  const reviewers = review.reviewers?.slice(0, 16).map((reviewer) => ({
    ...opt("lens", clipName(reviewer.lens)),
    ...opt("provider", clipName(reviewer.provider)),
    ...opt("model", clipName(reviewer.model)),
    ...opt("family", clipName(reviewer.family)),
    ...opt("effort", clipName(reviewer.effort)),
    ...opt("proposed", nonNegativeInt(reviewer.proposed)),
    ...opt("blocking", nonNegativeInt(reviewer.blocking)),
    ...opt("worth_fixing", nonNegativeInt(reviewer.worth_fixing)),
    ...opt("rejected", nonNegativeInt(reviewer.rejected)),
    ...opt("nits", nonNegativeInt(reviewer.nits)),
    ...opt("unique_confirmed", nonNegativeInt(reviewer.unique_confirmed)),
    ...opt("fallback", clipName(reviewer.fallback)),
  }));
  return {
    type: "review" as const,
    ...opt("repo", clipName(repo)),
    ...opt("target", clipName(review.target ?? prUrl)),
    ...opt("implementer_family", clipName(review.implementer_family)),
    ...opt("diff_lines", nonNegativeInt(review.diff_lines)),
    ...opt("reviewer_count", nonNegativeInt(review.reviewer_count)),
    ...opt("mixed", review.mixed),
    ...opt("total_confirmed", nonNegativeInt(review.total_confirmed)),
    ...opt("reviewers", reviewers),
  };
}

const coordinatePr = workflow(
  "coordinate-pr",
  {
    version: 1,
    payload: CoordinatePrPayload,
    returns: PrRunResult,
    asks: {
      question: "PR question",
      ready: "Mark PR ready",
      escalation: "PR needs decision",
    },
    onEnd: Effect.fn("onEnd")(function* (payload, end) {
      if (end.outcome !== "cancelled") return;
      const entry = store.entry(prStateKey(payload.parentRunId, payload.pr.key), PrState);
      const current = yield* entry.get;
      if (Option.isSome(current) && current.value.status === "pending") {
        const dropped: PrState = {
          status: "dropped",
          baseBranch: payload.pr.baseBranch || payload.defaultBaseBranch,
        };
        yield* entry.set(dropped);
        yield* signalAll(
          { workflow: "coordinate-pr", channel: prChannel(payload.parentRunId, payload.pr.key) },
          prStateToJson(dropped),
        );
      }
    }),
  },
  Effect.fn(function* (payload) {
    const { pr } = payload;
    const pool = activePool(payload.parentRunId);
    yield* title(`${pr.key}: ${pr.title}`);
    yield* tags(["coordinate", pr.key]);
    const firstIssueUrl = pr.issues.find(isHttpUrl);
    if (firstIssueUrl !== undefined) {
      yield* subject(firstIssueUrl);
    }

    const issueLinks = validLinks(
      pr.issues.map((url, index) => ({ label: `Issue ${index + 1}`, url })),
    );

    const publishState = (stepName: string, nextState: PrState) =>
      step(
        stepName,
        { returns: Schema.Void },
        Effect.gen(function* () {
          yield* store.entry(prStateKey(payload.parentRunId, pr.key), PrState).set(nextState);
          yield* signalAll(
            { workflow: "coordinate-pr", channel: prChannel(payload.parentRunId, pr.key) },
            prStateToJson(nextState),
          );
        }),
      );

    let prProvider: string | undefined;
    let prModel: string | undefined;
    let prEffort: string = pr.effort;
    let prThread:
      | { readonly threadId: string; readonly environment?: string | undefined }
      | undefined;
    let prUrl: string | undefined;
    let fixRoundsUsed = 0;
    const metricPrKey = clipName(`${payload.parentRunId.slice(0, 8)}:${pr.key}`);

    const recordPrOutcome = (
      stepName: string,
      event: "opened" | "fix_round" | "rate_limited" | "stopped" | "merged" | "dropped",
      extra?: {
        readonly reviewBlockingApplied?: number | undefined;
        readonly reviewWorthFixingApplied?: number | undefined;
        readonly harnessFallbacks?: ReadonlyArray<string> | undefined;
      },
    ) =>
      step.try(
        stepName,
        { returns: Schema.Void },
        prOutcomes
          .record({
            type: "pr_outcome",
            ...opt("repo", clipName(payload.repo)),
            ...opt("pr_key", metricPrKey),
            ...opt("pr_thread_id", clipName(prThread?.threadId)),
            ...opt("pr_url", prUrl === undefined ? undefined : prUrl.slice(0, 2048)),
            ...opt("provider", clipName(prProvider)),
            ...opt("model", clipName(prModel)),
            ...opt("effort", clipName(prEffort)),
            fix_rounds: fixRoundsUsed,
            ...opt("review_blocking_applied", nonNegativeInt(extra?.reviewBlockingApplied)),
            ...opt("review_worth_fixing_applied", nonNegativeInt(extra?.reviewWorthFixingApplied)),
            ...(extra?.harnessFallbacks && extra.harnessFallbacks.length > 0
              ? {
                  harness_fallbacks: extra.harnessFallbacks
                    .slice(0, 16)
                    .map((item) => item.slice(0, 200)),
                }
              : {}),
            event,
          })
          .pipe(Effect.asVoid),
      );

    let startBase = normalizeBranchName(pr.baseBranch) || payload.defaultBaseBranch;
    let stackedOnParent:
      | {
          readonly key: string;
          readonly headBranch: string;
          readonly baseBranch: string;
          readonly prUrl?: string | undefined;
        }
      | undefined;

    if (pr.dependsOn.length > 0) {
      const planEdges = payload.planDependencies ?? [];
      const ignoredDeps = new Set<string>();
      for (let depRound = 0; ; depRound++) {
        const activeDepKeys = pr.dependsOn.filter((depKey) => !ignoredDeps.has(depKey));
        if (activeDepKeys.length === 0) {
          startBase = normalizeBranchName(pr.baseBranch) || payload.defaultBaseBranch;
          stackedOnParent = undefined;
          break;
        }
        const depEntries = yield* step(
          `dep-read-${depRound}`,
          { returns: Schema.Array(DepStateEntry) },
          Effect.forEach(activeDepKeys, (depKey) =>
            store
              .entry(prStateKey(payload.parentRunId, depKey), PrState)
              .get.pipe(Effect.map((state) => ({ key: depKey, state: Option.getOrNull(state) }))),
          ),
        );

        const droppedDep = depEntries.find((entry) => entry.state?.status === "dropped");
        if (droppedDep !== undefined) {
          const decision = yield* ask(`dep-dropped-${droppedDep.key}`, {
            kind: "escalation",
            title: `${pr.key}: Dependency ${droppedDep.key} was dropped`,
            data: {
              body: [
                `**PR:** ${pr.key}: ${pr.title}`,
                `**Blocked dependency:** ${droppedDep.key}`,
                `**Default base:** \`${payload.defaultBaseBranch}\``,
                "",
                `${droppedDep.key} was dropped before ${pr.key} started. Choose whether to continue ${pr.key} without ${droppedDep.key}, or drop ${pr.key}.`,
              ].join("\n"),
            },
            ...(issueLinks.length === 0 ? {} : { links: issueLinks }),
            choices: [
              {
                value: "rebase",
                description: `Continue ${pr.key} without ${droppedDep.key}`,
              },
              { value: "drop", description: `Drop ${pr.key}` },
            ],
          });
          if (Option.isNone(decision) || decision.value.choice === "drop") {
            yield* publishState(`publish-dep-dropped-${droppedDep.key}`, {
              status: "dropped",
              baseBranch: startBase,
            });
            yield* recordPrOutcome(`record-dep-dropped-${droppedDep.key}`, "dropped");
            return yield* stop(`Dependency ${droppedDep.key} was dropped`);
          }
          ignoredDeps.add(droppedDep.key);
          continue;
        }

        const pendingDep = depEntries.find(
          (entry) => entry.state === null || entry.state.status === "pending",
        );
        if (pendingDep !== undefined) {
          yield* wait(`dep-wait-${pendingDep.key}-${depRound}`, {
            returns: PrState,
            channel: prChannel(payload.parentRunId, pendingDep.key),
            timeout: "2 hours",
          });
          continue;
        }

        const openDeps = depEntries.filter((entry) => entry.state?.status === "opened");
        const openTips = openDeps.filter(
          (candidate) =>
            !openDeps.some(
              (other) =>
                other.key !== candidate.key && ancestorsOf(other.key, planEdges).has(candidate.key),
            ),
        );

        if (openTips.length === 0) {
          startBase = normalizeBranchName(pr.baseBranch) || payload.defaultBaseBranch;
          stackedOnParent = undefined;
          break;
        }
        if (openTips.length === 1) {
          const tip = openTips[0]!;
          const tipHead = tip.state?.headBranch?.trim() ?? "";
          if (tipHead !== "") {
            startBase = tipHead;
            stackedOnParent = {
              key: tip.key,
              headBranch: tipHead,
              baseBranch: tip.state?.baseBranch ?? payload.defaultBaseBranch,
              prUrl: tip.state?.prUrl,
            };
            break;
          }
          yield* wait(`dep-merge-wait-${tip.key}-${depRound}`, {
            returns: PrState,
            channel: prChannel(payload.parentRunId, tip.key),
            timeout: "2 hours",
          });
          continue;
        }
        // Multiple unrelated open dependencies: wait until only one open stack tip remains.
        const waitTip = openTips[0]!;
        yield* wait(`dep-merge-wait-${waitTip.key}-${depRound}`, {
          returns: PrState,
          channel: prChannel(payload.parentRunId, waitTip.key),
          timeout: "2 hours",
        });
      }
    }

    const preparedPlaybook = yield* step(
      "prepare-playbook",
      { returns: PreparedPlaybook },
      playbooks.prepare("implement"),
    );

    const initialBrief = buildPrBrief({
      playbookPrompt: preparedPlaybook.prompt,
      repo: payload.repo,
      pr,
      startBase,
      prBase: startBase,
      stackedOn: stackedOnParent,
    });

    let questionRound = 0;
    let verifyFailures = 0;
    let nextBrief = initialBrief;
    let openedHeadBranch = "";
    let openedBaseBranch = startBase;
    let openedSummary = "";
    let openedReview: ReviewSummary | undefined;

    for (let attempt = 0; ; attempt++) {
      const turn = yield* within(
        pool,
        { limit: payload.concurrency },
        prThread === undefined
          ? agent.try(`implement-${attempt}`, {
              project: payload.project,
              title: `${pr.key}: ${pr.title}`,
              routingRole: routingRoleForEffort(pr.effort),
              workspace: {
                type: "worktree",
                baseRef: `origin/${startBase}`,
                startFromOrigin: true,
              },
              brief: nextBrief,
              returns: PrTurnOutcome,
              quiet: "45 minutes",
              timeout: "4 hours",
            })
          : agent.try(`implement-${attempt}`, {
              thread: prThread,
              brief: nextBrief,
              returns: PrTurnOutcome,
              quiet: "45 minutes",
              timeout: "4 hours",
            }),
      );

      if (turn.thread !== undefined) {
        prThread = turn.thread;
      }
      if (turn.model !== undefined) {
        prProvider = turn.model.providerInstanceId;
        prModel = turn.model.model;
        if (turn.model.effort !== undefined) prEffort = turn.model.effort;
      }
      if (attempt === 0 || turn.model !== undefined) {
        const dispatchHeadroom = turn.model?.headroom;
        yield* step.try(
          `record-dispatch-${attempt}`,
          { returns: Schema.Void },
          prOutcomes
            .record({
              type: "dispatch",
              ...opt("repo", clipName(payload.repo)),
              ...opt("pr_key", metricPrKey),
              ...opt("pr_thread_id", clipName(turn.thread?.threadId)),
              coordinator_provider: "workflow",
              ...opt("chosen_provider", clipName(prProvider)),
              ...opt("chosen_model", clipName(prModel)),
              ...opt("effort", clipName(prEffort)),
              ...opt(
                "routing_reason",
                turn.model?.routingReason === undefined
                  ? undefined
                  : turn.model.routingReason.slice(0, 500),
              ),
              ...opt("headroom", dispatchHeadroom),
            })
            .pipe(Effect.asVoid),
        );
      }

      if (turn.outcome === "failed") {
        if (isRateLimitReason(turn.reason)) {
          yield* recordPrOutcome(`record-rate-limit-${attempt}`, "rate_limited");
        }
        const decision = yield* ask(`impl-failed-${attempt}`, {
          kind: "escalation",
          title: `${pr.key}: PR thread failed`,
          data: {
            body: [
              `**PR:** ${pr.key}: ${pr.title}`,
              `**Base:** \`${startBase}\``,
              ...(pr.issues.length > 0 ? [`**Issues:** ${pr.issues.join(", ")}`] : []),
              "",
              `**Failure:** ${turn.reason}`,
            ].join("\n"),
          },
          ...(issueLinks.length === 0 ? {} : { links: issueLinks }),
          choices: [
            { value: "retry", description: "Retry the PR thread (optional guidance in Reason)" },
            { value: "drop", description: "Drop this PR" },
          ],
        });
        if (Option.isNone(decision) || decision.value.choice === "drop") {
          yield* publishState(`publish-failed-drop-${attempt}`, {
            status: "dropped",
            baseBranch: startBase,
          });
          yield* recordPrOutcome(`record-failed-drop-${attempt}`, "dropped");
          return yield* stop(`PR thread failed: ${turn.reason}`);
        }
        const note = decision.value.reason?.trim();
        nextBrief =
          prThread === undefined
            ? note
              ? `${initialBrief}\n\nAdditional user guidance:\n${note}`
              : initialBrief
            : note
              ? `Continue implementing ${pr.key}.\n\nUser guidance:\n${note}\n\nSubmit your result with \`t3_submit_output\` when done.`
              : `Continue implementing ${pr.key} from where you left off and submit your result with \`t3_submit_output\` when done.`;
        continue;
      }

      if (turn.value.status === "question") {
        const q = turn.value.question;
        const qIndex = questionRound++;
        const qLinks = validLinks([...issueLinks, ...(q.links ?? [])]);
        const answer = yield* ask(`question-${qIndex}`, {
          kind: "question",
          title: `${pr.key}: ${q.title}`,
          data: {
            body: formatQuestionBody({
              pr,
              unblocks: `Implementing and opening draft PR ${pr.key}`,
              question: q,
            }),
          },
          ...(qLinks.length === 0 ? {} : { links: qLinks }),
          choices: sanitizeRelayedChoices(q.choices),
        });
        if (Option.isNone(answer) || answer.value.choice === "drop") {
          yield* publishState(`publish-question-drop-${qIndex}`, {
            status: "dropped",
            baseBranch: startBase,
          });
          yield* recordPrOutcome(`record-question-drop-${qIndex}`, "dropped");
          return yield* stop("Dropped at PR question");
        }
        const replyText =
          answer.value.choice === "other"
            ? (answer.value.reason?.trim() ?? "")
            : answer.value.reason?.trim()
              ? `${answer.value.choice} (${answer.value.reason.trim()})`
              : answer.value.choice;
        nextBrief = `Answer to your question ("${q.title}"): ${replyText}\n\nContinue implementing ${pr.key}, open the draft PR when ready, and call \`t3_submit_output\`.`;
        continue;
      }

      if (turn.value.status === "stopped") {
        yield* recordPrOutcome(`record-stopped-${attempt}`, "stopped");
        const decision = yield* ask(`impl-stopped-${attempt}`, {
          kind: "escalation",
          title: `${pr.key}: PR thread stopped without opening a PR`,
          data: {
            body: [
              `**PR:** ${pr.key}: ${pr.title}`,
              `**Base:** \`${startBase}\``,
              ...(pr.issues.length > 0 ? [`**Issues:** ${pr.issues.join(", ")}`] : []),
              "",
              `**Stop reason:** ${turn.value.summary}`,
            ].join("\n"),
          },
          ...(issueLinks.length === 0 ? {} : { links: issueLinks }),
          choices: [
            {
              value: "retry",
              description: "Continue the PR thread with guidance in Reason",
              requireReason: true,
            },
            { value: "drop", description: "Drop this PR" },
          ],
        });
        if (Option.isNone(decision) || decision.value.choice === "drop") {
          yield* publishState(`publish-stopped-drop-${attempt}`, {
            status: "dropped",
            baseBranch: startBase,
          });
          yield* recordPrOutcome(`record-stopped-drop-${attempt}`, "dropped");
          return yield* stop(turn.value.summary);
        }
        nextBrief = `User guidance after your stop:\n${decision.value.reason?.trim() ?? ""}\n\nContinue implementing ${pr.key} and call \`t3_submit_output\` when done.`;
        continue;
      }

      const candidateUrl = turn.value.prUrl.trim();
      const verified = yield* step.try(
        `verify-pr-${attempt}`,
        { returns: LivePrDetail },
        pullRequests
          .read({ project: payload.project, url: candidateUrl })
          .pipe(Effect.map(summarizeLivePr)),
      );
      const verifiedHead = verified.outcome === "done" ? verified.value.headBranch.trim() : "";
      if (verified.outcome === "failed" || verifiedHead === "") {
        const verifyReason =
          verified.outcome === "failed"
            ? verified.reason
            : "The pull request returned by the forge has no head branch.";
        verifyFailures += 1;
        if (verifyFailures <= 2) {
          nextBrief = `Could not verify pull request "${candidateUrl}" on the forge: ${verifyReason}\n\nCheck that the draft PR exists and is pushed, then call \`t3_submit_output\` with the verified \`prUrl\`, \`headBranch\`, and \`baseBranch\`.`;
          continue;
        }
        const decision = yield* ask(`verify-pr-failed-${attempt}`, {
          kind: "escalation",
          title: `${pr.key}: Could not verify opened PR`,
          data: {
            body: [
              `**PR:** ${pr.key}: ${pr.title}`,
              `**Reported URL:** ${candidateUrl || "(empty)"}`,
              "",
              `**Forge error:** ${verifyReason}`,
            ].join("\n"),
          },
          ...(issueLinks.length === 0 ? {} : { links: issueLinks }),
          choices: [
            { value: "retry", description: "Ask the PR thread to fix and re-submit the PR URL" },
            { value: "drop", description: "Drop this PR" },
          ],
        });
        if (Option.isNone(decision) || decision.value.choice === "drop") {
          yield* publishState(`publish-verify-drop-${attempt}`, {
            status: "dropped",
            baseBranch: startBase,
          });
          yield* recordPrOutcome(`record-verify-drop-${attempt}`, "dropped");
          return yield* stop(`Could not verify opened PR: ${verifyReason}`);
        }
        verifyFailures = 0;
        const note = decision.value.reason?.trim();
        nextBrief = [
          `Could not verify pull request "${candidateUrl}" on the forge: ${verifyReason}`,
          ...(note ? ["", `User guidance:\n${note}`] : []),
          "",
          "Verify the PR exists, push any missing commits, and call `t3_submit_output` with the correct `prUrl`, `headBranch`, and `baseBranch`.",
        ].join("\n");
        continue;
      }

      const verifiedDetail = verified.value;
      const canonicalUrl = verifiedDetail.url.trim() || candidateUrl;
      if (verifiedDetail.state === "open" && !verifiedDetail.isDraft) {
        const converted = yield* step.try(
          `ensure-draft-${attempt}`,
          { returns: Schema.Void },
          pullRequests.act({ project: payload.project, url: canonicalUrl }, "draft"),
        );
        if (converted.outcome === "failed") {
          const decision = yield* ask(`ensure-draft-failed-${attempt}`, {
            kind: "escalation",
            title: `${pr.key}: PR #${verifiedDetail.number} opened ready and could not be converted to draft`,
            data: {
              body: [
                `**PR:** ${pr.key}: ${verifiedDetail.title}`,
                `**Pull request:** ${canonicalUrl}`,
                "",
                `Coordinate tried to convert PR #${verifiedDetail.number} back to draft so it stays gated on your approval, but the forge call failed: ${converted.reason}`,
              ].join("\n"),
            },
            links: validLinks([
              { label: `PR #${verifiedDetail.number}`, url: canonicalUrl },
              ...issueLinks,
            ]),
            choices: [
              { value: "continue", description: "Keep following this PR as-is" },
              { value: "drop", description: "Stop following this PR" },
            ],
          });
          if (Option.isNone(decision) || decision.value.choice === "drop") {
            yield* publishState(`publish-draft-drop-${attempt}`, {
              status: "dropped",
              prUrl: canonicalUrl,
              headBranch: verifiedHead,
              baseBranch: verifiedDetail.baseBranch.trim() || startBase,
            });
            yield* recordPrOutcome(`record-draft-drop-${attempt}`, "dropped");
            return yield* stop(`Could not convert PR to draft: ${converted.reason}`);
          }
        }
      }

      prUrl = canonicalUrl;
      openedHeadBranch = verifiedHead;
      openedBaseBranch = verifiedDetail.baseBranch.trim() || startBase;
      openedSummary = turn.value.summary.trim();
      openedReview = turn.value.review;
      break;
    }

    if (prUrl === undefined || prThread === undefined) {
      return yield* stop("PR thread ended without opening a PR");
    }
    const activePrUrl = prUrl;
    const activePrThread = prThread;

    if (isHttpUrl(activePrUrl)) {
      yield* subject(activePrUrl);
    }

    if (openedReview !== undefined) {
      yield* step.try(
        "record-review",
        { returns: Schema.Void },
        prOutcomes
          .record(buildReviewRecord(payload.repo, activePrUrl, openedReview))
          .pipe(Effect.asVoid),
      );
    }

    yield* recordPrOutcome("record-opened", "opened", {
      reviewBlockingApplied: openedReview?.blocking_applied,
      reviewWorthFixingApplied: openedReview?.worth_fixing_applied,
      harnessFallbacks: openedReview?.harness_fallbacks,
    });

    yield* publishState("publish-opened", {
      status: "opened",
      prUrl: activePrUrl,
      headBranch: openedHeadBranch,
      baseBranch: openedBaseBranch,
    });

    const prRef = { project: payload.project, url: activePrUrl };
    let retargeted = false;
    let parentClosedEscalated = false;
    let lastReadyAskedSha: string | null = null;
    let lastEscalatedRedKey: string | null = null;
    let followUpCounter = 0;

    const runFollowUp = Effect.fn(function* (label: string, initialFollowUpBrief: string) {
      let brief = initialFollowUpBrief;
      for (let stepIdx = 0; ; stepIdx++) {
        const turnId = followUpCounter++;
        const turn = yield* within(
          pool,
          { limit: payload.concurrency },
          agent.try(`${label}-${turnId}`, {
            thread: activePrThread,
            brief,
            returns: PrFollowUpOutcome,
            quiet: "45 minutes",
            timeout: "4 hours",
          }),
        );
        if (turn.outcome === "failed") {
          if (isRateLimitReason(turn.reason)) {
            yield* recordPrOutcome(`record-followup-rate-limit-${turnId}`, "rate_limited");
          }
          const decision = yield* ask(`followup-failed-${turnId}`, {
            kind: "escalation",
            title: `${pr.key}: Follow-up turn failed`,
            data: {
              body: [
                `**PR:** ${pr.key}: ${pr.title}`,
                `**Pull request:** ${activePrUrl}`,
                "",
                `**Failure:** ${turn.reason}`,
              ].join("\n"),
            },
            links: validLinks([{ label: `${pr.key} PR`, url: activePrUrl }, ...issueLinks]),
            choices: [
              { value: "retry", description: "Retry this follow-up (optional guidance in Reason)" },
              { value: "drop", description: "Stop following this PR" },
            ],
          });
          if (Option.isNone(decision) || decision.value.choice === "drop") {
            return "dropped" as const;
          }
          const note = decision.value.reason?.trim();
          brief = note
            ? `${initialFollowUpBrief}\n\nUser guidance:\n${note}`
            : initialFollowUpBrief;
          continue;
        }
        if (turn.value.status === "question") {
          const q = turn.value.question;
          const qIndex = questionRound++;
          const qLinks = validLinks([
            { label: `${pr.key} PR`, url: activePrUrl },
            ...issueLinks,
            ...(q.links ?? []),
          ]);
          const answer = yield* ask(`question-${qIndex}`, {
            kind: "question",
            title: `${pr.key}: ${q.title}`,
            data: {
              body: formatQuestionBody({
                pr,
                prUrl: activePrUrl,
                unblocks: `Updating ${pr.key} (${activePrUrl})`,
                question: q,
              }),
            },
            ...(qLinks.length === 0 ? {} : { links: qLinks }),
            choices: sanitizeRelayedChoices(q.choices),
          });
          if (Option.isNone(answer) || answer.value.choice === "drop") {
            return "dropped" as const;
          }
          const replyText =
            answer.value.choice === "other"
              ? (answer.value.reason?.trim() ?? "")
              : answer.value.reason?.trim()
                ? `${answer.value.choice} (${answer.value.reason.trim()})`
                : answer.value.choice;
          brief = `Answer to your question ("${q.title}"): ${replyText}\n\nFinish updating ${pr.key}, push, and call \`t3_submit_output\`.`;
          continue;
        }
        if (turn.value.status === "stopped") {
          yield* recordPrOutcome(`record-followup-stopped-${turnId}`, "stopped");
          const decision = yield* ask(`followup-stopped-${turnId}`, {
            kind: "escalation",
            title: `${pr.key}: PR thread stopped during follow-up`,
            data: {
              body: [
                `**PR:** ${pr.key}: ${pr.title}`,
                `**Pull request:** ${activePrUrl}`,
                "",
                `**Stop reason:** ${turn.value.summary}`,
              ].join("\n"),
            },
            links: validLinks([{ label: `${pr.key} PR`, url: activePrUrl }, ...issueLinks]),
            choices: [
              {
                value: "retry",
                description: "Continue with guidance in Reason",
                requireReason: true,
              },
              { value: "drop", description: "Stop following this PR" },
            ],
          });
          if (Option.isNone(decision) || decision.value.choice === "drop") {
            return "dropped" as const;
          }
          brief = `User guidance after your stop:\n${decision.value.reason?.trim() ?? ""}\n\nFinish updating ${pr.key}, push, and call \`t3_submit_output\`.`;
          continue;
        }
        if (turn.value.summary.trim()) {
          openedSummary = turn.value.summary.trim();
        }
        return "updated" as const;
      }
    });

    let skipNextChecksWait = false;
    for (let round = 0; ; round++) {
      if (!skipNextChecksWait) {
        yield* pullRequests.wait(`wait-checks-${round}`, prRef, {
          until: "checks",
          timeout: "4 hours",
        });
      }
      skipNextChecksWait = false;

      const detail = yield* step(
        `read-pr-${round}`,
        { returns: LivePrDetail },
        pullRequests.read(prRef).pipe(Effect.map(summarizeLivePr)),
      );

      if (detail.state === "merged") {
        yield* recordPrOutcome("record-merged", "merged");
        yield* publishState("publish-merged", {
          status: "merged",
          prUrl: activePrUrl,
          headBranch: detail.headBranch,
          baseBranch: detail.baseBranch,
        });
        return {
          key: pr.key,
          status: "merged" as const,
          prUrl: activePrUrl,
          fixRounds: fixRoundsUsed,
        };
      }

      if (detail.state === "closed") {
        yield* recordPrOutcome("record-closed", "dropped");
        yield* publishState("publish-closed", {
          status: "dropped",
          prUrl: activePrUrl,
          headBranch: detail.headBranch,
          baseBranch: detail.baseBranch,
        });
        return {
          key: pr.key,
          status: "dropped" as const,
          prUrl: activePrUrl,
          fixRounds: fixRoundsUsed,
        };
      }

      if (stackedOnParent !== undefined && !retargeted) {
        const parentState = yield* step(
          `check-parent-${round}`,
          { returns: Schema.NullOr(PrState) },
          store
            .entry(prStateKey(payload.parentRunId, stackedOnParent.key), PrState)
            .get.pipe(Effect.map(Option.getOrNull)),
        );
        const liveParentResult =
          parentState?.status !== "merged" && stackedOnParent.prUrl !== undefined
            ? yield* step.try(
                `read-parent-pr-${round}`,
                { returns: LivePrDetail },
                pullRequests
                  .read({ project: payload.project, url: stackedOnParent.prUrl })
                  .pipe(Effect.map(summarizeLivePr)),
              )
            : undefined;
        const liveParent =
          liveParentResult?.outcome === "done" ? liveParentResult.value : undefined;
        const parentMerged = parentState?.status === "merged" || liveParent?.state === "merged";
        const parentClosedWithoutMerge =
          !parentMerged && (liveParent?.state === "closed" || parentState?.status === "dropped");
        if (parentMerged) {
          retargeted = true;
          const targetBase =
            liveParent?.baseBranch.trim() || parentState?.baseBranch || stackedOnParent.baseBranch;
          if (
            detail.baseBranch === stackedOnParent.headBranch ||
            detail.mergeability === "conflicting"
          ) {
            const retargetResult = yield* runFollowUp(
              `retarget-${round}`,
              [
                `Parent PR ${stackedOnParent.key} merged into ${targetBase}.`,
                `If PR #${detail.number} (${activePrUrl}) still targets ${stackedOnParent.headBranch}, retarget its base branch to ${targetBase}.`,
                `Fetch origin/${targetBase}, resolve any merge conflict without rewriting committed history, run verification, push, and call \`t3_submit_output\` with \`{ status: "updated", summary }\`.`,
              ].join("\n"),
            );
            if (retargetResult === "dropped") {
              yield* recordPrOutcome(`record-retarget-drop-${round}`, "dropped");
              yield* publishState(`publish-retarget-drop-${round}`, {
                status: "dropped",
                prUrl: activePrUrl,
                headBranch: detail.headBranch,
                baseBranch: detail.baseBranch,
              });
              return yield* stop("Stopped following PR during parent retarget");
            }
            lastReadyAskedSha = null;
            lastEscalatedRedKey = null;
            continue;
          }
        } else if (parentClosedWithoutMerge && !parentClosedEscalated) {
          const parentLinks = validLinks([
            { label: `PR #${detail.number}`, url: activePrUrl },
            ...(stackedOnParent.prUrl
              ? [{ label: `${stackedOnParent.key} PR`, url: stackedOnParent.prUrl }]
              : []),
            ...issueLinks,
          ]);
          const parentDecision = yield* ask(`parent-closed-${round}`, {
            kind: "escalation",
            title: `${pr.key}: Parent PR ${stackedOnParent.key} closed without merging`,
            data: {
              body: [
                `**PR:** ${pr.key}: ${detail.title}`,
                `**Pull request:** ${activePrUrl}`,
                `**Stacked on:** ${stackedOnParent.key} (\`${stackedOnParent.headBranch}\`)`,
                `**Default base:** \`${payload.defaultBaseBranch}\``,
                "",
                `Parent PR ${stackedOnParent.key} closed without merging. Choose whether to retarget ${pr.key} onto \`${payload.defaultBaseBranch}\`, keep waiting, or stop following ${pr.key}.`,
              ].join("\n"),
            },
            ...(parentLinks.length === 0 ? {} : { links: parentLinks }),
            choices: [
              {
                value: "retarget",
                description: `Retarget ${pr.key} onto ${payload.defaultBaseBranch}`,
              },
              { value: "keep-waiting", description: "Keep watching without retargeting" },
              { value: "drop", description: "Stop following this PR" },
            ],
          });
          if (Option.isSome(parentDecision)) {
            if (parentDecision.value.choice === "drop") {
              yield* recordPrOutcome(`record-parent-closed-drop-${round}`, "dropped");
              yield* publishState(`publish-parent-closed-drop-${round}`, {
                status: "dropped",
                prUrl: activePrUrl,
                headBranch: detail.headBranch,
                baseBranch: detail.baseBranch,
              });
              return yield* stop("Stopped following PR after parent closed without merging");
            }
            if (parentDecision.value.choice === "retarget") {
              retargeted = true;
              const targetBase = payload.defaultBaseBranch;
              const retargetResult = yield* runFollowUp(
                `parent-closed-retarget-${round}`,
                [
                  `Parent PR ${stackedOnParent.key} closed without merging.`,
                  `Retarget PR #${detail.number} (${activePrUrl}) onto ${targetBase}, fetch origin/${targetBase}, update the branch so it cleanly applies against ${targetBase} without rewriting committed history, run verification, push, and call \`t3_submit_output\` with \`{ status: "updated", summary }\`.`,
                ].join("\n"),
              );
              if (retargetResult === "dropped") {
                yield* recordPrOutcome(`record-parent-closed-drop-${round}`, "dropped");
                yield* publishState(`publish-parent-closed-drop-${round}`, {
                  status: "dropped",
                  prUrl: activePrUrl,
                  headBranch: detail.headBranch,
                  baseBranch: detail.baseBranch,
                });
                return yield* stop("Stopped following PR during parent-closed retarget");
              }
              lastReadyAskedSha = null;
              lastEscalatedRedKey = null;
              continue;
            }
            parentClosedEscalated = true;
          }
        }
      }

      const prDedupKey =
        detail.headSha ??
        `no-sha:${detail.checksStatus}:${detail.mergeability}:${detail.baseBranch}`;
      const needsFix = detail.checksStatus === "failing" || detail.mergeability === "conflicting";
      if (needsFix) {
        if (fixRoundsUsed < payload.maxFixRounds) {
          if (!detail.isDraft) {
            yield* step.try(
              `draft-before-fix-${round}`,
              { returns: Schema.Void },
              pullRequests.act(prRef, "draft"),
            );
          }
          fixRoundsUsed += 1;
          const fixResult = yield* runFollowUp(
            `fix-${round}`,
            buildFixRoundBrief({
              pr,
              prUrl: activePrUrl,
              detail,
              fixRound: fixRoundsUsed,
            }),
          );
          if (fixResult === "dropped") {
            yield* recordPrOutcome(`record-fix-drop-${round}`, "dropped");
            yield* publishState(`publish-fix-drop-${round}`, {
              status: "dropped",
              prUrl: activePrUrl,
              headBranch: detail.headBranch,
              baseBranch: detail.baseBranch,
            });
            return yield* stop("Stopped following PR during fix round");
          }
          yield* recordPrOutcome(`record-fix-${round}`, "fix_round");
          lastReadyAskedSha = null;
          lastEscalatedRedKey = null;
          continue;
        }

        if (lastEscalatedRedKey !== prDedupKey) {
          const prLinks = validLinks([
            { label: `PR #${detail.number}`, url: activePrUrl },
            ...issueLinks,
          ]);
          const escalation = yield* ask(`fix-limit-${round}`, {
            kind: "escalation",
            title: `${pr.key}: PR #${detail.number} still needs fixes after ${fixRoundsUsed} fix round${fixRoundsUsed === 1 ? "" : "s"}`,
            data: {
              body: [
                `**PR:** ${pr.key}: ${detail.title}`,
                `**Pull request:** ${activePrUrl}`,
                `**Branches:** \`${detail.headBranch}\` -> \`${detail.baseBranch}\``,
                ...(detail.headSha ? [`**Commit:** \`${detail.headSha.slice(0, 7)}\``] : []),
                `**Mergeability:** ${detail.mergeability}`,
                `**Checks:** ${detail.checksStatus}`,
                `**Automatic fix rounds used:** ${fixRoundsUsed} of ${payload.maxFixRounds}`,
                ...(detail.failingChecks.length > 0
                  ? [
                      "",
                      "**Failing checks:**",
                      ...detail.failingChecks.map(
                        (check) =>
                          `- ${check.name} (${check.status})${check.description ? `: ${check.description}` : ""}`,
                      ),
                    ]
                  : []),
              ].join("\n"),
            },
            ...(prLinks.length === 0 ? {} : { links: prLinks }),
            choices: [
              {
                value: "fix-again",
                description: "Run one extra fix round (optional notes in Reason)",
              },
              { value: "keep-waiting", description: "Keep watching without starting a fix round" },
              { value: "drop", description: "Stop following this PR" },
            ],
          });
          if (Option.isSome(escalation)) {
            if (escalation.value.choice === "drop") {
              yield* recordPrOutcome(`record-limit-drop-${round}`, "dropped");
              yield* publishState(`publish-limit-drop-${round}`, {
                status: "dropped",
                prUrl: activePrUrl,
                headBranch: detail.headBranch,
                baseBranch: detail.baseBranch,
              });
              return yield* stop("Stopped following PR after fix round limit");
            }
            if (escalation.value.choice === "keep-waiting") {
              lastEscalatedRedKey = prDedupKey;
            }
            if (escalation.value.choice === "fix-again") {
              if (!detail.isDraft) {
                yield* step.try(
                  `draft-before-extra-fix-${round}`,
                  { returns: Schema.Void },
                  pullRequests.act(prRef, "draft"),
                );
              }
              fixRoundsUsed += 1;
              const extraResult = yield* runFollowUp(
                `extra-fix-${round}`,
                buildFixRoundBrief({
                  pr,
                  prUrl: activePrUrl,
                  detail,
                  fixRound: fixRoundsUsed,
                  userNotes: escalation.value.reason,
                }),
              );
              if (extraResult === "dropped") {
                yield* recordPrOutcome(`record-extra-fix-drop-${round}`, "dropped");
                yield* publishState(`publish-extra-fix-drop-${round}`, {
                  status: "dropped",
                  prUrl: activePrUrl,
                  headBranch: detail.headBranch,
                  baseBranch: detail.baseBranch,
                });
                return yield* stop("Stopped following PR during extra fix round");
              }
              yield* recordPrOutcome(`record-extra-fix-${round}`, "fix_round");
              lastReadyAskedSha = null;
              lastEscalatedRedKey = null;
              continue;
            }
          }
        }
      } else {
        lastEscalatedRedKey = null;
      }

      const checksClear = detail.checksStatus === "passing" || detail.checksStatus === "none";
      const noConflict = detail.mergeability !== "conflicting";
      if (checksClear && noConflict && detail.isDraft && lastReadyAskedSha !== prDedupKey) {
        lastReadyAskedSha = prDedupKey;
        const prLinks = validLinks([
          { label: `PR #${detail.number}`, url: activePrUrl },
          ...issueLinks,
        ]);
        const readyAnswer = yield* ask(`ready-${round}`, {
          kind: "ready",
          title: `${pr.key}: Mark PR #${detail.number} ready for review?`,
          data: {
            body: [
              `**PR:** ${pr.key}: ${detail.title}`,
              `**Pull request:** ${activePrUrl}`,
              `**Branches:** \`${detail.headBranch}\` -> \`${detail.baseBranch}\``,
              ...(detail.headSha ? [`**Commit:** \`${detail.headSha.slice(0, 7)}\``] : []),
              `**Checks:** ${detail.checksStatus}`,
              `**Mergeability:** ${detail.mergeability}`,
              ...(openedSummary ? ["", `**Summary:** ${openedSummary}`] : []),
            ].join("\n"),
          },
          ...(prLinks.length === 0 ? {} : { links: prLinks }),
          choices: [
            { value: "ready", description: "Mark ready for review" },
            { value: "keep-draft", description: "Keep as draft and keep watching" },
            {
              value: "feedback",
              description: "Send feedback to the PR thread",
              requireReason: true,
            },
            { value: "drop", description: "Stop following this PR" },
          ],
        });
        if (Option.isSome(readyAnswer)) {
          if (readyAnswer.value.choice === "ready") {
            const recheck = yield* step.try(
              `recheck-ready-${round}`,
              { returns: LivePrDetail },
              pullRequests.read(prRef).pipe(Effect.map(summarizeLivePr)),
            );
            const stillReadyToMark =
              recheck.outcome === "done" &&
              recheck.value.state === "open" &&
              recheck.value.isDraft &&
              recheck.value.headSha === detail.headSha &&
              (recheck.value.checksStatus === "passing" || recheck.value.checksStatus === "none") &&
              recheck.value.mergeability !== "conflicting";
            if (!stillReadyToMark) {
              lastReadyAskedSha = null;
              skipNextChecksWait = true;
              continue;
            }
            const markReady = yield* step.try(
              `mark-ready-${round}`,
              { returns: Schema.Void },
              pullRequests.act(prRef, "ready"),
            );
            if (markReady.outcome === "failed") {
              lastReadyAskedSha = null;
              const retryDecision = yield* ask(`mark-ready-failed-${round}`, {
                kind: "escalation",
                title: `${pr.key}: Could not mark PR #${detail.number} ready`,
                data: {
                  body: [
                    `**PR:** ${pr.key}: ${detail.title}`,
                    `**Pull request:** ${activePrUrl}`,
                    "",
                    `**Forge error:** ${markReady.reason}`,
                  ].join("\n"),
                },
                ...(prLinks.length === 0 ? {} : { links: prLinks }),
                choices: [
                  { value: "retry", description: "Try marking ready again" },
                  { value: "keep-draft", description: "Keep as draft for now" },
                  { value: "drop", description: "Stop following this PR" },
                ],
              });
              if (Option.isSome(retryDecision)) {
                if (retryDecision.value.choice === "drop") {
                  yield* recordPrOutcome(`record-mark-ready-drop-${round}`, "dropped");
                  yield* publishState(`publish-mark-ready-drop-${round}`, {
                    status: "dropped",
                    prUrl: activePrUrl,
                    headBranch: detail.headBranch,
                    baseBranch: detail.baseBranch,
                  });
                  return yield* stop(`Could not mark PR ready: ${markReady.reason}`);
                }
                if (retryDecision.value.choice === "keep-draft") {
                  lastReadyAskedSha = prDedupKey;
                } else {
                  skipNextChecksWait = true;
                  continue;
                }
              }
            }
          } else if (readyAnswer.value.choice === "feedback") {
            const feedbackResult = yield* runFollowUp(
              `feedback-${round}`,
              [
                `User feedback for ${pr.key} (${activePrUrl}):`,
                readyAnswer.value.reason?.trim() ?? "",
                "",
                'Apply the requested changes, verify, push a new commit, and call `t3_submit_output` with `{ status: "updated", summary }`.',
              ].join("\n"),
            );
            if (feedbackResult === "dropped") {
              yield* recordPrOutcome(`record-feedback-drop-${round}`, "dropped");
              yield* publishState(`publish-feedback-drop-${round}`, {
                status: "dropped",
                prUrl: activePrUrl,
                headBranch: detail.headBranch,
                baseBranch: detail.baseBranch,
              });
              return yield* stop("Stopped following PR during feedback round");
            }
            lastReadyAskedSha = null;
            continue;
          } else if (readyAnswer.value.choice === "drop") {
            yield* recordPrOutcome(`record-ready-drop-${round}`, "dropped");
            yield* publishState(`publish-ready-drop-${round}`, {
              status: "dropped",
              prUrl: activePrUrl,
              headBranch: detail.headBranch,
              baseBranch: detail.baseBranch,
            });
            return yield* stop("Stopped following PR");
          }
        }
      }

      const mergeStanding = yield* pullRequests.wait(`wait-merge-${round}`, prRef, {
        until: "merged",
        timeout: stackedOnParent !== undefined && !retargeted ? "30 minutes" : "4 hours",
      });
      if (Option.isSome(mergeStanding) && mergeStanding.value.state !== "open") {
        skipNextChecksWait = true;
      }
    }
  }),
);

workflow(
  "coordinate",
  {
    version: 1,
    payload: CoordinatePayload,
    asks: {
      plan: "Approve plan",
      question: "PR question",
      ready: "Mark PR ready",
      escalation: "PR needs decision",
    },
    onEnd: Effect.fn("onEnd")(function* (_payload, end) {
      const prefix = `coordinate/${end.id}/`;
      const rows = yield* store.entries(prefix, Schema.Json);
      for (const row of rows) {
        yield* store.entry(row.key, Schema.Json).delete;
      }
    }),
  },
  Effect.fn(function* (payload, run) {
    const request = payload.request.trim();
    if (!request) {
      return yield* stop("Coordinate request is empty");
    }
    const concurrency = clampInt(
      payload.concurrency,
      DEFAULT_CONCURRENCY,
      MIN_CONCURRENCY,
      MAX_CONCURRENCY,
    );
    const maxFixRounds = clampInt(
      payload.maxFixRounds,
      DEFAULT_MAX_FIX_ROUNDS,
      MIN_MAX_FIX_ROUNDS,
      MAX_MAX_FIX_ROUNDS,
    );

    yield* title(`Coordinate: ${compactText(request, 120)}`);
    yield* tags(["coordinate"]);

    const loadedContext = yield* step.try(
      "load-context",
      { returns: RepoContext },
      Effect.gen(function* () {
        const openIssues = yield* issues
          .list({ project: payload.project, state: "open", limit: 50 })
          .pipe(Effect.orElseSucceed(() => []));
        const openPullRequests = yield* pullRequests
          .list({ project: payload.project, state: "open", limit: 50 })
          .pipe(Effect.orElseSucceed(() => []));
        return {
          issues: openIssues.map((issue) => ({
            displayKey: issue.displayKey,
            title: issue.title,
            url: issue.url,
          })),
          pullRequests: openPullRequests.map((pr) => ({
            number: pr.number,
            title: pr.title,
            url: pr.url,
            headBranch: pr.headBranch,
            baseBranch: pr.baseBranch,
            isDraft: pr.isDraft,
          })),
        };
      }),
    );

    const baseBranchOverride = payload.baseBranch
      ? normalizeBranchName(payload.baseBranch) || undefined
      : undefined;
    const repoContext = loadedContext.outcome === "done" ? loadedContext.value : undefined;
    const initialPlannerBrief = buildPlannerBrief({
      request,
      baseBranchOverride,
      context: repoContext,
    });

    let plannerThread:
      | { readonly threadId: string; readonly environment?: string | undefined }
      | undefined;
    let approvedPlan: CoordinatePlan | undefined;
    let revisionNotes: string | undefined;

    for (let planRound = 0; ; planRound++) {
      const planned =
        plannerThread === undefined
          ? yield* agent(`plan-${planRound}`, {
              project: payload.project,
              title: `Coordinate plan: ${compactText(request, 80)}`,
              routingRole: "implementer-high",
              workspace: { type: "root" },
              brief: initialPlannerBrief,
              returns: CoordinatePlan,
              timeout: "30 minutes",
            })
          : yield* agent(`plan-${planRound}`, {
              thread: plannerThread,
              brief: `Revise the coordinate plan using the user's feedback:\n${revisionNotes ?? ""}\n\nStay strictly read-only and call \`t3_submit_output\` with the updated plan.`,
              returns: CoordinatePlan,
              timeout: "30 minutes",
            });

      plannerThread = planned.thread;
      let checked = normalizeAndValidatePlan(planned.value, baseBranchOverride);
      if (!checked.ok) {
        const repaired = yield* agent(`plan-repair-${planRound}`, {
          thread: plannerThread,
          brief: `Your plan failed validation: ${checked.error}\n\nFix the plan and call \`t3_submit_output\`.`,
          returns: CoordinatePlan,
          timeout: "15 minutes",
        });
        checked = normalizeAndValidatePlan(repaired.value, baseBranchOverride);
        if (!checked.ok) {
          return yield* stop(`Invalid coordinate plan: ${checked.error}`);
        }
      }
      const plan = checked.plan;

      const planLinks = validLinks(
        plan.prs.flatMap((pr) => pr.issues.map((url) => ({ label: `${pr.key} issue`, url }))),
      );
      const decision = yield* ask(`approve-plan-${planRound}`, {
        kind: "plan",
        title: `Approve plan (${plan.prs.length} PR${plan.prs.length === 1 ? "" : "s"})`,
        data: { body: formatPlanMarkdown(plan, concurrency, maxFixRounds) },
        ...(planLinks.length === 0 ? {} : { links: planLinks }),
        choices: [
          { value: "approve", description: "Start PR threads for this plan" },
          {
            value: "revise",
            description: "Revise the plan using notes in Reason",
            requireReason: true,
          },
          { value: "cancel", description: "Stop without launching PRs" },
        ],
      });

      if (Option.isNone(decision) || decision.value.choice === "cancel") {
        return yield* stop("Plan not approved");
      }
      if (decision.value.choice === "approve") {
        approvedPlan = plan;
        break;
      }
      revisionNotes = decision.value.reason?.trim() ?? "";
    }

    if (approvedPlan === undefined) {
      return yield* stop("Plan not approved");
    }
    const plan = approvedPlan;

    yield* step(
      "init-pr-states",
      { returns: Schema.Void },
      Effect.forEach(
        plan.prs,
        (pr) =>
          store.entry(prStateKey(run.id, pr.key), PrState).set({
            status: "pending",
            baseBranch: pr.baseBranch.trim() || plan.defaultBaseBranch,
          }),
        { discard: true },
      ),
    );

    const planDependencies = plan.prs.map((pr) => ({ key: pr.key, dependsOn: pr.dependsOn }));
    const results = yield* Effect.forEach(
      plan.prs,
      (pr) =>
        invoke(
          `pr-${pr.key}`,
          coordinatePr,
          {
            parentRunId: run.id,
            project: payload.project,
            repo: plan.repo,
            defaultBaseBranch: plan.defaultBaseBranch,
            concurrency,
            maxFixRounds,
            pr,
            planDependencies,
          },
          { key: `${run.id}/${pr.key}` },
        ),
      { concurrency: "unbounded" },
    );

    return {
      repo: plan.repo,
      prs: plan.prs.map((pr, index) => ({
        key: pr.key,
        title: pr.title,
        result: results[index],
      })),
    };
  }),
);
