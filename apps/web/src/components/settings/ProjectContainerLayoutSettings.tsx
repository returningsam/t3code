import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  type ContainerLayoutUnavailableReason,
  type ProjectUpdateContainerLayoutInput,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

/**
 * The container layout settings in t3.json beside each checkout's main checkout. They are per
 * repository, so they show only when the settings scope is a project.
 */
export function ProjectContainerLayoutSettings() {
  const { scope } = useSettingsScope();
  if (scope.kind !== "project" && scope.kind !== "checkout") return null;
  const checkouts = scope.members.filter((member) => !member.isScratch);
  return checkouts.map((member) => (
    <CheckoutContainerLayout
      key={member.physicalProjectKey}
      member={member}
      showCheckout={checkouts.length > 1}
    />
  ));
}

function CheckoutContainerLayout({
  member,
  showCheckout,
}: {
  member: SidebarProjectGroupMember;
  showCheckout: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const environmentId = member.environmentId;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canWrite = useAtomValue(
    filesystemEnvironment.updateContainerLayout.permissionAtom(environmentId),
  );
  const query = useEnvironmentQuery(
    canRead
      ? filesystemEnvironment.containerLayout({ environmentId, input: { projectId: member.id } })
      : null,
  );
  const update = useAtomCommand(filesystemEnvironment.updateContainerLayout, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  // Remounts the inputs once a save settles, so they show what was saved, not what was typed.
  const [saves, setSaves] = useState(0);
  const prefixEdited = useRef(false);
  const boardEdited = useRef(false);
  const settings = query.data;

  if (settings === null) {
    return query.error === null ? null : (
      <SettingsSection id="project-container-layout" title={gt`Repository layout`}>
        <SettingsRow
          title={gt`Could not load the repository layout`}
          description={query.error}
          control={
            <Button size="xs" variant="outline" onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }

  const save = async (change: Omit<ProjectUpdateContainerLayoutInput, "projectId">) => {
    setSaving(true);
    const result = await update({ environmentId, input: { projectId: member.id, ...change } });
    setSaving(false);
    setSaves((count) => count + 1);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not save the repository layout`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
    query.refresh();
  };
  const disabled = !canWrite || saving || query.isPending || settings.unavailable !== null;
  const unavailableReason: Record<ContainerLayoutUnavailableReason, string> = {
    "worktree-workflow-off": gt`Turn on Worktree workflow tools for this environment to use these settings.`,
    "not-git": gt`Needs a Git repository.`,
    "no-main-folder": gt`Needs the main checkout in a folder named main.`,
    "inside-work-tree": gt`The folder holding the main checkout is inside another Git repository, so these settings can't be saved.`,
    "invalid-file": gt`t3.json beside the main checkout isn't a JSON object, so these settings can't be saved.`,
    "commented-file": gt`t3.json beside the main checkout has comments or trailing commas, so these settings can't be saved.`,
    "unreadable-file": gt`t3.json beside the main checkout can't be read, so these settings can't be saved.`,
    "symlink-file": gt`t3.json beside the main checkout is a symbolic link, so these settings can't be saved.`,
  };

  return (
    <SettingsSection id="project-container-layout" title={gt`Repository layout`}>
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>Saved in t3.json beside the main checkout, outside the repository.</T>
        {showCheckout ? (
          <span className="mt-1 block truncate">
            {member.environmentLabel ?? gt`Environment`} · {member.workspaceRoot}
          </span>
        ) : null}
      </p>
      <SettingsRow
        {...searchableSetting("container-layout")}
        description={gt`New worktrees go in a worktrees folder beside the main checkout, on branches that start with the prefix below. The main checkout gets the same branch without the prefix, tracking it.`}
        status={
          settings.unavailable !== null
            ? unavailableReason[settings.unavailable]
            : settings.containerLayout && settings.legacyWtFile
              ? gt`Imported from the .wt file beside the main checkout.`
              : undefined
        }
        control={
          <Switch
            checked={settings.containerLayout}
            disabled={disabled}
            onCheckedChange={(checked) => void save({ containerLayout: checked })}
            aria-label={gt`Use the container layout`}
          />
        }
      />
      {settings.containerLayout ? (
        <SettingsRow
          title={gt`Worktree branch prefix`}
          description={gt`Worktree branches start with this, such as wt/add-search. Leave empty for wt.`}
          control={
            <Input
              key={`${saves}:${settings.branchPrefix}`}
              aria-label={gt`Worktree branch prefix`}
              autoCapitalize="none"
              spellCheck={false}
              disabled={disabled}
              defaultValue={settings.branchPrefix}
              onChange={() => {
                prefixEdited.current = true;
              }}
              onBlur={(event) => {
                const value = event.target.value.trim();
                if (prefixEdited.current && value !== settings.branchPrefix)
                  void save({ branchPrefix: value });
                prefixEdited.current = false;
              }}
            />
          }
        />
      ) : null}
      <SettingsRow
        title={gt`GitHub project board`}
        description={gt`The board for this repository's issues, as owner/number, such as octo-org/5. Leave empty for none.`}
        control={
          <Input
            key={`${saves}:${settings.projectBoard ?? ""}`}
            aria-label={gt`GitHub project board`}
            autoCapitalize="none"
            spellCheck={false}
            disabled={disabled}
            defaultValue={settings.projectBoard ?? ""}
            onChange={() => {
              boardEdited.current = true;
            }}
            onBlur={(event) => {
              const value = event.target.value.trim();
              if (boardEdited.current && value !== (settings.projectBoard ?? ""))
                void save({ projectBoard: value });
              boardEdited.current = false;
            }}
          />
        }
      />
      {!canWrite ? (
        <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <T>This connection cannot change repository settings.</T>
        </p>
      ) : null}
    </SettingsSection>
  );
}
