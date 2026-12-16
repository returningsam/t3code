import type { EnvironmentId, PrOutcomeReport } from "@t3tools/contracts";
import { formatCount, formatPercent } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { prOutcomeReport } from "../../state/prOutcomes";
import { useEnvironmentQuery } from "../../state/query";
import type { EnvironmentUsageStatus } from "../../state/usage";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { useHasPrOutcomes } from "./usePrOutcomesTab";

const ALL_REPOS = "";

export function UsagePrOutcomes({
  environments: selectedEnvironments,
  days,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly days: number;
}) {
  const hasPrOutcomes = useHasPrOutcomes();
  const environments = selectedEnvironments.filter((environment) =>
    hasPrOutcomes(environment.environmentId),
  );
  if (environments.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>No selected environment has Labs → Worktree workflow on, which PR outcomes need.</T>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-10">
      {environments.map((environment) =>
        environment.canReadDiagnostics ? (
          <EnvironmentPrOutcomes
            key={environment.environmentId}
            environmentId={environment.environmentId}
            label={environments.length > 1 ? environment.label : null}
            days={days}
          />
        ) : (
          <p key={environment.environmentId} className="text-sm text-muted-foreground">
            {environment.error}
          </p>
        ),
      )}
    </div>
  );
}

function EnvironmentPrOutcomes({
  environmentId,
  label,
  days,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly days: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const [repo, setRepo] = useState(ALL_REPOS);
  const { data, error } = useEnvironmentQuery(
    prOutcomeReport({
      environmentId,
      input: repo === ALL_REPOS ? { days } : { days, repo },
    }),
    m,
  );
  const repos = data?.repos ?? [];

  return (
    <div className="flex flex-col gap-6">
      <div className="flex min-h-7 items-center justify-between gap-3">
        {label === null ? (
          <span />
        ) : (
          <h2 className="text-sm font-medium text-foreground">{label}</h2>
        )}
        <Select value={repo} onValueChange={(value) => setRepo(value ?? ALL_REPOS)}>
          <SelectTrigger
            aria-label={gt`Repository`}
            size="compact"
            variant="ghost"
            className="w-auto min-w-0"
          >
            <SelectValue>{repo === ALL_REPOS ? gt`All repositories` : repo}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={ALL_REPOS}>
              <T>All repositories</T>
            </SelectItem>
            {(repos.includes(repo) || repo === ALL_REPOS ? repos : [repo, ...repos]).map((name) => (
              <SelectItem key={name} value={name}>
                {name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {error !== null ? (
        <p className="py-12 text-center text-sm text-muted-foreground">{error}</p>
      ) : data === null ? (
        <PrOutcomesSkeleton />
      ) : data.counts.dispatches + data.counts.reviews + data.counts.prOutcomes === 0 ? (
        <div className="flex flex-col gap-1 py-12 text-center text-sm text-muted-foreground">
          <p>
            <T>No PR outcomes were recorded in this window.</T>
          </p>
          <p className="text-xs">
            <T>
              Agents record them with the <code>record_pr_outcome</code> tool as they dispatch,
              review, and ship pull requests.
            </T>
          </p>
        </div>
      ) : (
        <PrOutcomesReport report={data} />
      )}
    </div>
  );
}

function PrOutcomesReport({ report }: { readonly report: PrOutcomeReport }) {
  const gt = useGT();
  const locale = useLocale();
  const count = (value: number) => formatCount(value, locale);
  const percent = (value: number | null) =>
    value === null ? "-" : formatPercent(value / 100, 1, locale);
  const prs = report.prQuality.reduce((sum, row) => sum + row.prs, 0);
  const merged = report.prQuality.reduce((sum, row) => sum + row.merged, 0);
  const rateLimits = new Map(report.rateLimitsByProvider.map(({ name, count }) => [name, count]));
  const { mixedThreeReviewer: mixed, piLocal } = report;

  return (
    <>
      <section>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-4">
          <Figure label={gt`Pull requests`} value={count(prs)} />
          <Figure label={gt({ context: "pull request state" })`Merged`} value={count(merged)} />
          <Figure label={gt`Dispatches`} value={count(report.counts.dispatches)} />
          <Figure label={gt`Review runs`} value={count(report.counts.reviews)} />
        </dl>
      </section>

      <ReportTable
        title={gt`Outcomes by model`}
        label={gt`PR outcomes by provider, model, and effort`}
        columns={[
          gt`Provider`,
          gt`Model`,
          gt`Effort`,
          gt`PRs`,
          gt({ context: "pull request state" })`Opened`,
          gt({ context: "pull request state" })`Merged`,
          gt({ context: "pull request state" })`Stopped`,
          gt({ context: "pull request state" })`Dropped`,
          gt`Rate limited`,
          gt`Avg fix rounds`,
        ]}
        textColumns={3}
        rows={report.prQuality.map((row) => ({
          key: `${row.provider}\n${row.model}\n${row.effort}`,
          cells: [
            row.provider,
            row.model,
            row.effort,
            count(row.prs),
            count(row.opened),
            count(row.merged),
            count(row.stopped),
            count(row.dropped),
            count(row.rateLimited),
            row.avgFixRounds.toLocaleString(locale, { maximumFractionDigits: 2 }),
          ],
        }))}
        empty={gt`No PR events in this window.`}
      />

      <ReportTable
        title={gt`Review findings`}
        label={gt`Review findings by model family, model, and lens`}
        columns={[
          gt`Family`,
          gt`Model`,
          gt`Lens`,
          gt`Runs`,
          gt`Proposed`,
          gt`Blocking`,
          gt`Worth fixing`,
          gt`Rejected`,
          gt`Precision`,
          gt`Unique`,
        ]}
        textColumns={3}
        rows={report.reviews.map((row) => ({
          key: `${row.family}\n${row.model}\n${row.lens}`,
          cells: [
            row.family,
            row.model,
            row.lens,
            count(row.runs),
            count(row.proposed),
            count(row.blocking),
            count(row.worthFixing),
            count(row.rejected),
            percent(row.precision),
            count(row.uniqueConfirmed),
          ],
        }))}
        empty={gt`No reviews in this window.`}
        footer={
          mixed.confirmed === 0 && piLocal.runs === 0 ? undefined : (
            <>
              {mixed.confirmed > 0 ? (
                <p>
                  {gt`In mixed three-reviewer runs, ${{ share: percent(mixed.share) }} of confirmed catches came only from a family other than the implementer's (${{ unique: count(mixed.nonImplementerUnique) }} of ${{ confirmed: count(mixed.confirmed) }}).`}
                </p>
              ) : null}
              {piLocal.runs > 0 ? (
                <p>
                  {gt`Local model reviews fell back in ${{ share: percent(piLocal.share) }} of runs (${{ fallbacks: count(piLocal.fallbacks) }} of ${{ runs: count(piLocal.runs) }}).`}
                </p>
              ) : null}
            </>
          )
        }
      />

      <ReportTable
        title={gt`Routing`}
        label={gt`Dispatches by provider and routing reason`}
        columns={[gt`Provider`, gt`Reason`, gt`Dispatches`, gt`Avg quota left`, gt`Rate limits`]}
        textColumns={2}
        rows={report.routing.map((row) => ({
          key: `${row.provider}\n${row.reason}`,
          cells: [
            row.provider,
            row.reason,
            count(row.dispatches),
            percent(row.avgHeadroomLeft),
            count(rateLimits.get(row.provider) ?? 0),
          ],
        }))}
        empty={gt`No dispatches in this window.`}
      />

      {report.harnessFallbacks.length > 0 ? (
        <ReportTable
          title={gt`Harness fallbacks`}
          label={gt`Harness fallbacks`}
          columns={[gt`Fallback`, gt`Count`]}
          textColumns={1}
          rows={report.harnessFallbacks.map(({ name, count: times }) => ({
            key: name,
            cells: [name, count(times)],
          }))}
          empty=""
        />
      ) : null}
    </>
  );
}

function Figure({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-base font-medium text-foreground tabular-nums">{value}</dd>
    </div>
  );
}

function ReportTable({
  title,
  label,
  columns,
  textColumns,
  rows,
  empty,
  footer,
}: {
  readonly title: string;
  readonly label: string;
  readonly columns: readonly string[];
  /** Leading columns that hold names; the rest are right-aligned figures. */
  readonly textColumns: number;
  readonly rows: readonly { readonly key: string; readonly cells: readonly string[] }[];
  readonly empty: string;
  readonly footer?: ReactNode;
}) {
  const align = (index: number) => (index < textColumns ? "text-left" : "text-right");
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-sm font-medium text-foreground">{title}</h2>
      <div
        className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        role="region"
        aria-label={label}
        tabIndex={0}
      >
        <table className="w-full text-sm whitespace-nowrap">
          <thead>
            <tr className="border-b border-border text-xs text-muted-foreground">
              {columns.map((column, index) => (
                <th
                  key={column}
                  className={cn("py-2 pl-4 font-normal first:pl-2 last:pr-2", align(index))}
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="py-6 text-center text-muted-foreground">
                  {empty}
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr
                  key={row.key}
                  className="border-b border-border/50 transition-colors hover:bg-muted/50"
                >
                  {row.cells.map((cell, index) => (
                    <td
                      // oxlint-disable-next-line react/no-array-index-key -- cells are positional columns
                      key={index}
                      className={cn(
                        "py-2 pl-4 first:pl-2 last:pr-2",
                        align(index),
                        index < textColumns
                          ? "text-foreground"
                          : "text-muted-foreground tabular-nums",
                      )}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {footer === undefined ? null : (
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">{footer}</div>
      )}
    </section>
  );
}

function PrOutcomesSkeleton() {
  return (
    <>
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-4">
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className="flex flex-col gap-1">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-6 w-12" />
          </div>
        ))}
      </div>
      {[0, 1, 2].map((index) => (
        <section key={index} className="flex flex-col gap-3">
          <Skeleton className="h-5 w-32" />
          <Skeleton className="h-36" />
        </section>
      ))}
    </>
  );
}
