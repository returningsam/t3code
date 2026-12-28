import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PlaybookSkillEntry,
  PlaybookSkillProvider,
  ServerPlaybookSkillsStatus,
} from "@t3tools/contracts/playbooks";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

const PROVIDER_NAMES: Record<PlaybookSkillProvider, string> = {
  claude: "Claude Code",
  antigravity: "Antigravity",
};

const isInstalled = (entry: PlaybookSkillEntry) =>
  entry.state === "current" || entry.state === "outdated";

/**
 * Installs the playbooks as provider skills on each machine. It shows with the Labs switch off
 * too, while a machine still has installed files, so they can always be removed.
 */
export function PlaybookSkillsSettings() {
  const { connectedEnvironments } = useSettingsScope();
  const environments = connectedEnvironments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.playbookSkills === true,
  );
  const workflowEnabled = (environment: (typeof environments)[number]) =>
    environment.serverConfig?.settings.worktreeWorkflowEnabled === true;
  // Search finds this section only where the switch is on, and that machine's section always shows.
  const anchorIndex = Math.max(0, environments.findIndex(workflowEnabled));

  return environments.map((environment, index) => (
    <EnvironmentPlaybookSkills
      key={environment.environmentId}
      environmentId={environment.environmentId}
      environmentLabel={environment.label}
      showEnvironmentLabel={environments.length > 1}
      workflowEnabled={workflowEnabled(environment)}
      isAnchor={index === anchorIndex}
    />
  ));
}

function EnvironmentPlaybookSkills({
  environmentId,
  environmentLabel,
  showEnvironmentLabel,
  workflowEnabled,
  isAnchor,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentLabel: boolean;
  readonly workflowEnabled: boolean;
  readonly isAnchor: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canChange = useAtomValue(
    serverEnvironment.installPlaybookSkills.permissionAtom(environmentId),
  );
  const query = useEnvironmentQuery(
    canRead ? serverEnvironment.playbookSkillsStatus({ environmentId, input: {} }) : null,
  );
  const install = useAtomCommand(serverEnvironment.installPlaybookSkills, {
    reportFailure: false,
  });
  const uninstall = useAtomCommand(serverEnvironment.uninstallPlaybookSkills, {
    reportFailure: false,
  });
  const [running, setRunning] = useState<"install" | "uninstall" | null>(null);
  const [changed, setChanged] = useState<{
    readonly status: ServerPlaybookSkillsStatus;
    readonly at: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const status =
    changed !== null && changed.at >= query.dataUpdatedAt ? changed.status : query.data;
  const anyInstalled =
    status?.providers.some((provider) => provider.entries.some(isInstalled)) === true;

  if (!canRead || (!workflowEnabled && !anyInstalled)) return null;

  const run = async (action: "install" | "uninstall") => {
    setRunning(action);
    setError(null);
    const result = await (action === "install" ? install : uninstall)({
      environmentId,
      input: {},
    });
    setRunning(null);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, messages));
    } else {
      setChanged({ status: result.value, at: Date.now() });
    }
    query.refresh();
  };

  const section = searchableSetting("playbook-skills");
  const loadFailed = query.error !== null && status === null;

  return (
    <SettingsSection
      id={isAnchor ? section.id : undefined}
      title={
        showEnvironmentLabel
          ? gt`${{ title: section.title }} · ${{ environmentLabel }}`
          : section.title
      }
      description={gt`Installs the playbooks as native skills in Claude Code and Antigravity, so the same commands work in a plain claude or agy terminal session. T3 Code keeps the installed copies up to date.`}
    >
      {loadFailed ? (
        <SettingsRow
          title={gt`Could not load the installed skills`}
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
              ? gt`Checking installed skills…`
              : anyInstalled
                ? gt({ context: "playbook skills are installed" })`Installed`
                : gt({ context: "playbook skills are not installed" })`Not installed`
          }
          status={
            error !== null ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : !canChange ? (
              gt`This connection cannot install or remove skills on this machine.`
            ) : undefined
          }
          control={
            <>
              {workflowEnabled ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canChange || running !== null || status === null}
                  onClick={() => void run("install")}
                >
                  {running === "install" ? <Spinner size="sm" /> : null}
                  <T context="verb, installs the playbook skills">Install</T>
                </Button>
              ) : null}
              {anyInstalled ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canChange || running !== null}
                  onClick={() => void run("uninstall")}
                >
                  {running === "uninstall" ? <Spinner size="sm" /> : null}
                  <T context="verb, removes the installed playbook skills">Uninstall</T>
                </Button>
              ) : null}
            </>
          }
        >
          {status !== null ? (
            <ul className="mb-2 space-y-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5 text-xs">
              {status.providers.map((provider) => {
                const count = provider.entries.filter(
                  (entry) => entry.kind === "skill" && isInstalled(entry),
                ).length;
                return (
                  <li key={provider.provider} className="text-muted-foreground">
                    <span className="block font-medium text-foreground">
                      {PROVIDER_NAMES[provider.provider]}
                    </span>
                    {provider.available ? (
                      <>
                        <span className="block">
                          {gt`${plural(
                            { count },
                            {
                              one: part`${{ count }} skill installed`,
                              other: part`${{ count }} skills installed`,
                            },
                          )}`}
                        </span>
                        <code className="block break-all font-mono">{provider.directory}</code>
                      </>
                    ) : (
                      <span className="block">
                        <T>Not found on this machine</T>
                      </span>
                    )}
                    {provider.entries
                      .filter((entry) => entry.state === "conflict")
                      .map((entry) => (
                        <span key={`${entry.kind}:${entry.name}`} className="block text-warning">
                          {entry.kind === "skill"
                            ? gt`${{ name: entry.name }} is skipped because a skill with that name already exists and T3 Code did not write it.`
                            : gt`${{ name: entry.name }} is skipped because an agent with that name already exists and T3 Code did not write it.`}
                        </span>
                      ))}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </SettingsRow>
      )}
    </SettingsSection>
  );
}
