import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HeavyQueueJobSource } from "@t3tools/contracts/heavyQueue";
import { part, plural, T, useGT, Var } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { formatShortTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

export function HeavyQueueSettings() {
  const { connectedEnvironments } = useSettingsScope();
  const enabledEnvironments = connectedEnvironments.filter(
    (environment) =>
      environment.serverConfig?.environment.capabilities.heavyQueue === true &&
      environment.serverConfig.settings.worktreeWorkflowEnabled === true,
  );
  if (enabledEnvironments.length === 0) return null;

  return enabledEnvironments.map((environment, index) => (
    <EnvironmentHeavyQueueStatus
      key={environment.environmentId}
      environmentId={environment.environmentId}
      environmentLabel={environment.label}
      showEnvironmentLabel={enabledEnvironments.length > 1}
      isFirst={index === 0}
    />
  ));
}

function EnvironmentHeavyQueueStatus({
  environmentId,
  environmentLabel,
  showEnvironmentLabel,
  isFirst,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentLabel: boolean;
  readonly isFirst: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const query = useEnvironmentQuery(
    canRead ? filesystemEnvironment.heavyQueueStatus({ environmentId, input: {} }) : null,
  );
  const section = searchableSetting("heavy-queue");
  const status = query.data;
  const formatQueueTime = (iso: string) => formatShortTimestamp(iso, timestampFormat) || iso;

  const sourceLabel: Record<HeavyQueueJobSource, string> = {
    "t3-cli": gt`T3 CLI`,
    "t3-mcp": gt`T3 MCP`,
    external: gt`External`,
  };

  if (!canRead) return null;

  return (
    <SettingsSection
      id={isFirst ? section.id : undefined}
      title={
        showEnvironmentLabel
          ? gt`${{ title: section.title }} · ${{ environmentLabel }}`
          : section.title
      }
      description={gt`Runs full test suites, typechecks, builds, and installs one at a time across sessions using the shared lock. Keep git push and other light commands outside the heavy queue so they do not wait behind long jobs.`}
    >
      {query.error !== null && status === null ? (
        <SettingsRow
          title={gt`Could not load heavy queue status`}
          description={query.error}
          control={
            <Button size="xs" variant="outline" disabled={query.isPending} onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      ) : (
        <SettingsRow
          title={
            status === null
              ? gt`Checking queue status…`
              : !status.available
                ? gt`Unavailable`
                : status.locked
                  ? gt`Running`
                  : gt`Idle`
          }
          description={
            status === null ? undefined : (
              <T>
                Lock file:{" "}
                <code className="font-mono">
                  <Var>{status.lockPath}</Var>
                </code>
              </T>
            )
          }
          status={query.error ?? undefined}
          control={
            <Button size="xs" variant="outline" disabled={query.isPending} onClick={query.refresh}>
              {query.isPending ? <Spinner size="sm" /> : null}
              <T>Refresh</T>
            </Button>
          }
        >
          {status !== null && status.locked ? (
            <div className="mb-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-xs">
              {status.holder !== null ? (
                <>
                  <p className="font-medium text-foreground">
                    <T>Current holder</T>
                  </p>
                  <p className="mt-1 break-all font-mono text-foreground">{status.holder.who}</p>
                  <p className="mt-1 text-muted-foreground">
                    {[
                      sourceLabel[status.holder.source],
                      ...(status.holder.pid !== null
                        ? [gt`PID ${{ pid: status.holder.pid }}`]
                        : []),
                      ...(status.holder.startedAt !== null
                        ? [gt`Started ${{ time: formatQueueTime(status.holder.startedAt) }}`]
                        : []),
                    ].join(" · ")}
                  </p>
                </>
              ) : (
                <p className="text-muted-foreground">
                  <T>Lock is held by another process.</T>
                </p>
              )}
            </div>
          ) : null}
          {status !== null && status.waiters.length > 0 ? (
            <div className="mb-2 space-y-1.5 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5 text-xs">
              <p className="font-medium text-foreground">
                {gt`${plural(
                  { count: status.waiters.length },
                  {
                    one: part`${{ count: status.waiters.length }} waiting job`,
                    other: part`${{ count: status.waiters.length }} waiting jobs`,
                  },
                )}`}
              </p>
              <ul className="space-y-1.5">
                {status.waiters.map((waiter) => (
                  <li key={waiter.id} className="text-muted-foreground">
                    <span className="block break-all font-mono text-foreground">{waiter.who}</span>
                    <span>
                      {[
                        sourceLabel[waiter.source],
                        gt`PID ${{ pid: waiter.pid }}`,
                        gt`Queued ${{ time: formatQueueTime(waiter.queuedAt) }}`,
                      ].join(" · ")}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </SettingsRow>
      )}
    </SettingsSection>
  );
}
