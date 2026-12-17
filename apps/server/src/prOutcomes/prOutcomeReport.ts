// Summarizes recorded PR outcome events the way `wt metrics report` does, which this replaces.
import type {
  PrOutcomeEvent,
  PrOutcomeQualityRow,
  PrOutcomeReport,
  PrOutcomeReviewRow,
  PrOutcomeRoutingRow,
} from "@t3tools/contracts";

type DispatchEvent = Extract<PrOutcomeEvent, { readonly type: "dispatch" }>;
type ReviewEvent = Extract<PrOutcomeEvent, { readonly type: "review" }>;
type PullRequestEvent = Extract<PrOutcomeEvent, { readonly type: "pr_outcome" }>;

const UNKNOWN = "unknown";
const TRAILING_EFFORT_PATTERN = /^(.+)-(low|medium|high|xhigh|max)$/i;

const orUnknown = (value: string | undefined) => (value ? value : UNKNOWN);
const trimmed = (value: string | undefined) => value?.trim() ?? "";

/** Strips trailing effort suffixes from model slugs while leaving `wt:` agent names intact. */
function splitModelEffort(
  rawModel: string | undefined,
  rawEffort: string | undefined,
): { readonly model: string; readonly effort: string } {
  const modelInput = trimmed(rawModel);
  const effortInput = trimmed(rawEffort).toLowerCase();
  const explicitEffort = effortInput !== "" && effortInput !== UNKNOWN ? effortInput : undefined;
  if (modelInput === "") return { model: UNKNOWN, effort: explicitEffort ?? UNKNOWN };
  if (!modelInput.startsWith("wt:")) {
    const match = TRAILING_EFFORT_PATTERN.exec(modelInput);
    const prefix = match?.[1]?.trim();
    if (prefix && match?.[2]) {
      return { model: prefix, effort: explicitEffort ?? match[2].toLowerCase() };
    }
  }
  return { model: modelInput, effort: explicitEffort ?? UNKNOWN };
}

const roundTo = (value: number, digits: number) => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};

const percent = (part: number, whole: number) =>
  whole > 0 ? roundTo((part / whole) * 100, 1) : null;

const compareKeys = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => {
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
};

const sortedByKey = <Row>(rows: Iterable<readonly [ReadonlyArray<string>, Row]>) =>
  [...rows].toSorted(([a], [b]) => compareKeys(a, b)).map(([, row]) => row);

const increment = (counts: Map<string, number>, name: string, by = 1) =>
  counts.set(name, (counts.get(name) ?? 0) + by);

const namedCounts = (counts: Map<string, number>) =>
  [...counts]
    .map(([name, count]) => ({ name, count }))
    .toSorted((a, b) => b.count - a.count || compareKeys([a.name], [b.name]));

const validPrUrl = (raw: string | undefined) => {
  const url = trimmed(raw);
  return url.startsWith("https://") || url.startsWith("http://") ? url : "";
};

/** Quota left for the chosen provider: its `provider:model` entry first, then the bare provider. */
const chosenHeadroom = (event: DispatchEvent): number | null => {
  const headroom = event.headroom;
  if (headroom === undefined || !event.chosen_provider) return null;
  const keys = event.chosen_model
    ? [`${event.chosen_provider}:${event.chosen_model}`, event.chosen_provider]
    : [event.chosen_provider];
  for (const key of keys) {
    if (!Object.hasOwn(headroom, key)) continue;
    const entry = headroom[key];
    const left = typeof entry === "number" ? entry : entry?.left;
    if (left !== undefined) return left;
  }
  return null;
};

function routingRows(dispatches: ReadonlyArray<DispatchEvent>): PrOutcomeRoutingRow[] {
  const buckets = new Map<
    string,
    { key: [string, string]; dispatches: number; headrooms: number[] }
  >();
  for (const event of dispatches) {
    const key: [string, string] = [
      orUnknown(event.chosen_provider),
      orUnknown(event.routing_reason),
    ];
    const id = JSON.stringify(key);
    const bucket = buckets.get(id) ?? { key, dispatches: 0, headrooms: [] };
    buckets.set(id, bucket);
    bucket.dispatches += 1;
    const headroom = chosenHeadroom(event);
    if (headroom !== null) bucket.headrooms.push(headroom);
  }
  return sortedByKey(
    [...buckets.values()].map(
      (bucket) =>
        [
          bucket.key,
          {
            provider: bucket.key[0],
            reason: bucket.key[1],
            dispatches: bucket.dispatches,
            avgHeadroomLeft:
              bucket.headrooms.length === 0
                ? null
                : roundTo(
                    bucket.headrooms.reduce((sum, value) => sum + value, 0) /
                      bucket.headrooms.length,
                    1,
                  ),
          },
        ] as const,
    ),
  );
}

interface PullRequestState {
  readonly repo: string;
  provider: string;
  model: string;
  effort: string;
  authoritative: boolean;
  prUrl: string;
  threadId: string;
  prKey: string;
  readonly events: Set<string>;
  fixRounds: number;
  readonly fallbacks: Set<string>;
}

const mergeStates = (into: PullRequestState, from: PullRequestState) => {
  for (const event of from.events) into.events.add(event);
  for (const fallback of from.fallbacks) into.fallbacks.add(fallback);
  into.fixRounds = Math.max(into.fixRounds, from.fixRounds);
  if (!into.prUrl && from.prUrl) into.prUrl = from.prUrl;
  if (!into.threadId && from.threadId) into.threadId = from.threadId;
  if (!into.prKey && from.prKey) into.prKey = from.prKey;
  if (from.authoritative && !into.authoritative) {
    into.provider = from.provider;
    into.model = from.model;
    into.effort = from.effort;
    into.authoritative = true;
    return;
  }
  if (into.provider === UNKNOWN) into.provider = from.provider;
  if (into.model === UNKNOWN) into.model = from.model;
  if (into.effort === UNKNOWN) into.effort = from.effort;
};

const scopedKey = (repo: string, value: string) => JSON.stringify([repo, value]);

function foldPullRequestStates(events: ReadonlyArray<PullRequestEvent>) {
  const states = new Map<number, PullRequestState>();
  const byUrl = new Map<string, number>();
  const byThread = new Map<string, number>();
  const byOpenKey = new Map<string, number>();
  const rateLimitsByProvider = new Map<string, number>();
  let nextId = 0;

  const repoint = (from: number, to: number) => {
    for (const index of [byUrl, byThread, byOpenKey]) {
      for (const [key, id] of index) if (id === from) index.set(key, to);
    }
  };

  for (const event of events) {
    const provider = orUnknown(event.provider);
    const { model, effort } = splitModelEffort(
      trimmed(event.implementer_model) || event.model,
      event.effort,
    );
    const kind = orUnknown(event.event);
    if (kind === "rate_limited") increment(rateLimitsByProvider, provider);

    const repo = event.repo ?? "";
    const threadId = trimmed(event.pr_thread_id);
    const prUrl = validPrUrl(event.pr_url);
    const prKey = trimmed(event.pr_key);
    const scoped = (value: string) => scopedKey(repo, value);

    const matched: number[] = [];
    const urlMatch = prUrl ? byUrl.get(scoped(prUrl)) : undefined;
    if (urlMatch !== undefined) matched.push(urlMatch);
    const threadMatch = threadId ? byThread.get(scoped(threadId)) : undefined;
    if (threadMatch !== undefined && !matched.includes(threadMatch)) matched.push(threadMatch);
    const keyMatch = prKey ? byOpenKey.get(scoped(prKey)) : undefined;
    const keyed = keyMatch === undefined ? undefined : states.get(keyMatch);
    if (keyMatch !== undefined && keyed !== undefined && !matched.includes(keyMatch)) {
      const closed = keyed.events.has("merged") || keyed.events.has("dropped");
      const urlConflict = prUrl !== "" && keyed.prUrl !== "" && keyed.prUrl !== prUrl;
      const threadConflict =
        threadId !== "" && keyed.threadId !== "" && keyed.threadId !== threadId;
      if (!closed && !urlConflict && !threadConflict) matched.push(keyMatch);
    }

    let id: number;
    if (matched.length === 0) {
      nextId += 1;
      id = nextId;
      states.set(id, {
        repo,
        provider,
        model,
        effort,
        authoritative: false,
        prUrl,
        threadId,
        prKey,
        events: new Set(),
        fixRounds: 0,
        fallbacks: new Set(),
      });
    } else {
      id = matched[0]!;
      for (const other of matched.slice(1)) {
        const state = states.get(other);
        if (other === id || state === undefined) continue;
        states.delete(other);
        mergeStates(states.get(id)!, state);
        repoint(other, id);
      }
    }

    const state = states.get(id)!;
    if (prUrl) {
      state.prUrl = prUrl;
      byUrl.set(scoped(prUrl), id);
    }
    if (threadId) {
      state.threadId = threadId;
      byThread.set(scoped(threadId), id);
    }
    if (prKey) {
      state.prKey = prKey;
      if (kind === "merged" || kind === "dropped") {
        if (byOpenKey.get(scoped(prKey)) === id) byOpenKey.delete(scoped(prKey));
      } else {
        byOpenKey.set(scoped(prKey), id);
      }
    }

    // `opened` and `merged` name who built the PR; other events only fill gaps.
    const authoritative = kind === "opened" || kind === "merged";
    if (authoritative || state.provider === UNKNOWN) {
      if (provider !== UNKNOWN) state.provider = provider;
    }
    if (authoritative || state.model === UNKNOWN) {
      if (model !== UNKNOWN) state.model = model;
    }
    if (authoritative || state.effort === UNKNOWN) {
      if (effort !== UNKNOWN) state.effort = effort;
    }
    if (authoritative) state.authoritative = true;

    state.events.add(kind);
    for (const fallback of event.harness_fallbacks ?? []) {
      if (fallback) state.fallbacks.add(fallback);
    }
    if (event.fix_rounds !== undefined) {
      state.fixRounds = Math.max(state.fixRounds, event.fix_rounds);
    } else if (kind === "fix_round") {
      state.fixRounds += 1;
    }
  }
  return { states, byUrl, byThread, byOpenKey, rateLimitsByProvider };
}

/**
 * Folds `pr_outcome` events into one state per PR. Events name a PR by URL, by
 * its thread, or by the coordinator's key, which a later PR may reuse once the
 * first merges or is dropped, so a key only matches a PR that is still open.
 */
function pullRequestStates(
  events: ReadonlyArray<PullRequestEvent>,
  priorOutcomes: ReadonlyArray<PullRequestEvent>,
) {
  const current = foldPullRequestStates(events);
  if (priorOutcomes.length > 0) {
    const prior = foldPullRequestStates(priorOutcomes);
    for (const state of current.states.values()) {
      if (state.provider !== UNKNOWN && state.model !== UNKNOWN && state.effort !== UNKNOWN) {
        continue;
      }
      const scoped = (value: string) => scopedKey(state.repo, value);
      let matchedId =
        (state.prUrl ? prior.byUrl.get(scoped(state.prUrl)) : undefined) ??
        (state.threadId ? prior.byThread.get(scoped(state.threadId)) : undefined);
      if (matchedId === undefined && state.prKey) {
        const keyId = prior.byOpenKey.get(scoped(state.prKey));
        const keyed = keyId === undefined ? undefined : prior.states.get(keyId);
        if (keyed !== undefined) {
          const closed = keyed.events.has("merged") || keyed.events.has("dropped");
          const urlConflict =
            state.prUrl !== "" && keyed.prUrl !== "" && keyed.prUrl !== state.prUrl;
          const threadConflict =
            state.threadId !== "" && keyed.threadId !== "" && keyed.threadId !== state.threadId;
          if (!closed && !urlConflict && !threadConflict) matchedId = keyId;
        }
      }
      const priorState = matchedId === undefined ? undefined : prior.states.get(matchedId);
      if (priorState === undefined) continue;
      if (state.provider === UNKNOWN && priorState.provider !== UNKNOWN) {
        state.provider = priorState.provider;
      }
      if (state.model === UNKNOWN && priorState.model !== UNKNOWN) {
        state.model = priorState.model;
      }
      if (state.effort === UNKNOWN && priorState.effort !== UNKNOWN) {
        state.effort = priorState.effort;
      }
    }
  }
  return {
    states: [...current.states.values()],
    rateLimitsByProvider: current.rateLimitsByProvider,
  };
}

function qualityRows(states: ReadonlyArray<PullRequestState>): PrOutcomeQualityRow[] {
  const buckets = new Map<
    string,
    { key: [string, string, string]; row: Omit<PrOutcomeQualityRow, "avgFixRounds"> }
  >();
  const fixRounds = new Map<string, number>();
  for (const state of states) {
    const key: [string, string, string] = [state.provider, state.model, state.effort];
    const id = JSON.stringify(key);
    const bucket = buckets.get(id) ?? {
      key,
      row: {
        provider: key[0],
        model: key[1],
        effort: key[2],
        prs: 0,
        opened: 0,
        merged: 0,
        stopped: 0,
        dropped: 0,
        rateLimited: 0,
      },
    };
    buckets.set(id, bucket);
    const { row } = bucket;
    const has = (kind: string) => state.events.has(kind);
    bucket.row = {
      ...row,
      prs: row.prs + 1,
      opened: row.opened + (has("opened") || has("merged") ? 1 : 0),
      merged: row.merged + (has("merged") ? 1 : 0),
      stopped: row.stopped + (has("stopped") ? 1 : 0),
      dropped: row.dropped + (has("dropped") ? 1 : 0),
      rateLimited: row.rateLimited + (has("rate_limited") ? 1 : 0),
    };
    increment(fixRounds, id, state.fixRounds);
  }
  return sortedByKey(
    [...buckets].map(
      ([id, bucket]) =>
        [
          bucket.key,
          {
            ...bucket.row,
            avgFixRounds: roundTo((fixRounds.get(id) ?? 0) / bucket.row.prs, 2),
          },
        ] as const,
    ),
  );
}

function reviewSummary(reviews: ReadonlyArray<ReviewEvent>, fallbacks: Map<string, number>) {
  const buckets = new Map<
    string,
    { key: [string, string, string, string]; row: PrOutcomeReviewRow }
  >();
  let mixedConfirmed = 0;
  let mixedNonImplementerUnique = 0;
  let piLocalRuns = 0;
  let piLocalFallbacks = 0;

  for (const event of reviews) {
    if (event.reviewers === undefined) continue;
    const implementerFamily = event.implementer_family;
    const mixedThree = event.mixed === true && event.reviewer_count === 3;
    let uniqueSum = 0;
    let sharedSum = 0;
    let maxConfirmed = 0;
    let nonImplementerUnique = 0;

    for (const reviewer of event.reviewers) {
      const family = orUnknown(reviewer.family);
      const { model, effort } = splitModelEffort(reviewer.model, reviewer.effort);
      const lens = orUnknown(trimmed(reviewer.lens).toLowerCase());
      const fallback = reviewer.fallback ?? "";
      if (fallback) increment(fallbacks, fallback);
      if (reviewer.provider === "pi-local" || family === "local" || fallback.includes("pi_local")) {
        piLocalRuns += 1;
        if (fallback) piLocalFallbacks += 1;
      }

      const proposed = reviewer.proposed ?? 0;
      const blocking = reviewer.blocking ?? 0;
      const worthFixing = reviewer.worth_fixing ?? 0;
      const rejected = reviewer.rejected ?? 0;
      const nits = reviewer.nits ?? 0;
      const uniqueConfirmed = reviewer.unique_confirmed ?? 0;
      const confirmed = blocking + worthFixing;

      const key: [string, string, string, string] = [family, model, effort, lens];
      const id = JSON.stringify(key);
      const row = buckets.get(id)?.row ?? {
        family,
        model,
        effort,
        lens,
        runs: 0,
        proposed: 0,
        blocking: 0,
        worthFixing: 0,
        rejected: 0,
        nits: 0,
        uniqueConfirmed: 0,
        precision: null,
      };
      buckets.set(id, {
        key,
        row: {
          ...row,
          runs: row.runs + 1,
          proposed: row.proposed + proposed,
          blocking: row.blocking + blocking,
          worthFixing: row.worthFixing + worthFixing,
          rejected: row.rejected + rejected,
          nits: row.nits + nits,
          uniqueConfirmed: row.uniqueConfirmed + uniqueConfirmed,
        },
      });

      if (mixedThree) {
        const unique = Math.min(uniqueConfirmed, confirmed);
        uniqueSum += unique;
        sharedSum += Math.max(0, confirmed - unique);
        maxConfirmed = Math.max(maxConfirmed, confirmed);
        if (implementerFamily && family !== implementerFamily && family !== "local") {
          nonImplementerUnique += unique;
        }
      }
    }

    if (mixedThree) {
      // Without a reported total, a finding two reviewers both confirmed counts once.
      mixedConfirmed +=
        event.total_confirmed ??
        Math.max(maxConfirmed, uniqueSum + Math.floor((sharedSum + 1) / 2));
      mixedNonImplementerUnique += nonImplementerUnique;
    }
  }

  const rows = sortedByKey(
    [...buckets.values()].map(({ key, row }) => {
      const confirmed = row.blocking + row.worthFixing;
      return [key, { ...row, precision: percent(confirmed, confirmed + row.rejected) }] as const;
    }),
  );
  return {
    rows,
    mixedThreeReviewer: {
      confirmed: mixedConfirmed,
      nonImplementerUnique: mixedNonImplementerUnique,
      share: percent(mixedNonImplementerUnique, mixedConfirmed),
    },
    piLocal: {
      runs: piLocalRuns,
      fallbacks: piLocalFallbacks,
      share: percent(piLocalFallbacks, piLocalRuns),
    },
  };
}

/** `events` are the window's, in the order they were recorded. */
export function buildPrOutcomeReport(
  events: ReadonlyArray<PrOutcomeEvent>,
  options: {
    readonly days: number;
    readonly repo: string | undefined;
    readonly priorOutcomes?: ReadonlyArray<PullRequestEvent> | undefined;
  },
): PrOutcomeReport {
  const repos = [...new Set(events.flatMap((event) => (event.repo ? [event.repo] : [])))].toSorted(
    (a, b) => compareKeys([a], [b]),
  );
  const repo = options.repo || undefined;
  const shown = repo === undefined ? events : events.filter((event) => event.repo === repo);
  const dispatches = shown.filter((event): event is DispatchEvent => event.type === "dispatch");
  const reviews = shown.filter((event): event is ReviewEvent => event.type === "review");
  const outcomes = shown.filter((event): event is PullRequestEvent => event.type === "pr_outcome");
  const priorOutcomes =
    options.priorOutcomes === undefined
      ? []
      : repo === undefined
        ? options.priorOutcomes
        : options.priorOutcomes.filter((event) => event.repo === repo);

  const fallbacks = new Map<string, number>();
  const { states, rateLimitsByProvider } = pullRequestStates(outcomes, priorOutcomes);
  for (const state of states) {
    for (const fallback of state.fallbacks) increment(fallbacks, fallback);
  }
  const review = reviewSummary(reviews, fallbacks);

  return {
    days: options.days,
    repo: repo ?? null,
    repos,
    counts: {
      dispatches: dispatches.length,
      reviews: reviews.length,
      prOutcomes: outcomes.length,
    },
    routing: routingRows(dispatches),
    rateLimitsByProvider: namedCounts(rateLimitsByProvider),
    prQuality: qualityRows(states),
    reviews: review.rows,
    mixedThreeReviewer: review.mixedThreeReviewer,
    piLocal: review.piLocal,
    harnessFallbacks: namedCounts(fallbacks),
  };
}
