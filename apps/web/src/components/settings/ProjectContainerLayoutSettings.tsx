import { useAtom, useAtomValue } from "@effect/atom-react";
import { derivePhysicalProjectKeyFromPath } from "@t3tools/client-runtime/state/project-grouping";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  type ContainerLayoutUnavailableReason,
  type ProjectConvertToContainerLayoutResult,
  type ProjectUpdateContainerLayoutInput,
} from "@t3tools/contracts";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";
import { part, plural, T, useGT, Var } from "gt-react";
import { useRef, useState } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiStateStore } from "../../uiStateStore";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

const convertedContainerLayoutAtom = Atom.family((_key: string) =>
  Atom.make<ProjectConvertToContainerLayoutResult | null>(null).pipe(Atom.keepAlive),
);

/**
 * The container layout settings in t3.json beside each checkout's main checkout. They are per
 * repository, so they show only when the settings scope is a project.
 */
export function ProjectContainerLayoutSettings() {
  const { scope } = useSettingsScope();
  if (scope.kind !== "project" && scope.kind !== "checkout") return null;
  const checkouts = scope.members.filter((member) => !member.isScratch);
  return checkouts.map((member, index) => (
    <CheckoutContainerLayout
      key={`${member.environmentId}:${member.id}`}
      member={member}
      showCheckout={checkouts.length > 1}
      isFirst={index === 0}
    />
  ));
}

function CheckoutContainerLayout({
  member,
  showCheckout,
  isFirst,
}: {
  member: SidebarProjectGroupMember;
  showCheckout: boolean;
  isFirst: boolean;
}) {
  const gt = useGT();
  const { connectedEnvironments, search, selectScope } = useSettingsScope();
  const searchableSetting = useSearchableSetting();
  const groupingOverrides = useClientSettings(
    (settings) => settings.sidebarProjectGroupingOverrides,
  );
  const renameProjectOrderKey = useUiStateStore((state) => state.renameProjectOrderKey);
  const environmentId = member.environmentId;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canWrite = useAtomValue(
    filesystemEnvironment.updateContainerLayout.permissionAtom(environmentId),
  );
  const canConvert = useAtomValue(
    filesystemEnvironment.convertToContainerLayout.permissionAtom(environmentId),
  );
  const query = useEnvironmentQuery(
    canRead
      ? filesystemEnvironment.containerLayout({ environmentId, input: { projectId: member.id } })
      : null,
  );
  const update = useAtomCommand(filesystemEnvironment.updateContainerLayout, {
    reportFailure: false,
  });
  const convert = useAtomCommand(filesystemEnvironment.convertToContainerLayout, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const [converting, setConverting] = useState(false);
  const [confirmConvertOpen, setConfirmConvertOpen] = useState(false);
  const [convertedResult, setConvertedResult] = useAtom(
    convertedContainerLayoutAtom(`${environmentId}:${member.id}`),
  );
  // Remounts the inputs once a save settles, so they show what was saved, not what was typed.
  const [saves, setSaves] = useState(0);
  const prefixEdited = useRef(false);
  const boardEdited = useRef(false);
  const settings = query.data;

  if (settings === null) {
    return query.error === null ? null : (
      <SettingsSection
        id={isFirst ? "project-container-layout" : undefined}
        title={gt`Repository layout`}
      >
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

  const runConvert = async () => {
    setConverting(true);
    const result = await convert({ environmentId, input: { projectId: member.id } });
    setConverting(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not convert to container layout`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
      query.refresh();
      return;
    }
    setConfirmConvertOpen(false);
    setConvertedResult(result.value);
    const previousKey = member.physicalProjectKey;
    const nextKey = derivePhysicalProjectKeyFromPath(environmentId, result.value.mainCheckout);
    if (nextKey !== previousKey) {
      renameProjectOrderKey(previousKey, nextKey);
      const groupingOverride = groupingOverrides[previousKey];
      if (groupingOverride !== undefined) {
        const otherOverrides = Object.fromEntries(
          Object.entries(groupingOverrides).filter(([key]) => key !== previousKey),
        );
        void updateClientSettings({
          sidebarProjectGroupingOverrides: { ...otherOverrides, [nextKey]: groupingOverride },
        });
      }
      if (search.checkout === previousKey || search.project === previousKey) {
        selectScope({
          ...search,
          ...(search.checkout === previousKey ? { checkout: nextKey } : {}),
          ...(search.project === previousKey ? { project: nextKey } : {}),
        });
      }
    }
    query.refresh();
  };

  const disabled =
    !canWrite || saving || converting || query.isPending || settings.unavailable !== null;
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

  const supportsConvert =
    connectedEnvironments.find((candidate) => candidate.environmentId === environmentId)
      ?.serverConfig?.environment.capabilities.containerLayoutConvert === true;
  const showConvertRow =
    supportsConvert && settings.unavailable === "no-main-folder" && settings.convertible;
  const targetMainPath = resolveWorkspaceFilePath("main", member.workspaceRoot);
  const containerLayoutRow = searchableSetting("container-layout");
  const convertContainerLayoutRow = searchableSetting("convert-container-layout");

  return (
    <SettingsSection
      id={isFirst ? "project-container-layout" : undefined}
      title={gt`Repository layout`}
    >
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>Saved in t3.json beside the main checkout, outside the repository.</T>
        {showCheckout ? (
          <span className="mt-1 block truncate">
            {member.environmentLabel ?? gt`Environment`} · {member.workspaceRoot}
          </span>
        ) : null}
      </p>
      {convertedResult !== null ? (
        <div className="mx-3 mb-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-xs text-foreground sm:mx-4">
          <p className="font-medium">
            <T>
              Moved repository to{" "}
              <code className="font-mono">
                <Var>{convertedResult.mainCheckout}</Var>
              </code>
              .
            </T>
          </p>
          {convertedResult.repairedWorktrees.length > 0 ? (
            <p className="mt-1 text-muted-foreground">
              {gt`${plural(
                { count: convertedResult.repairedWorktrees.length },
                {
                  one: part`Repaired ${{ count: convertedResult.repairedWorktrees.length }} linked worktree.`,
                  other: part`Repaired ${{ count: convertedResult.repairedWorktrees.length }} linked worktrees.`,
                },
              )}`}
            </p>
          ) : null}
          <p className="mt-1 text-muted-foreground">
            <T>
              Claude Code's per-project folder (memory and sessions) is still keyed to the old path{" "}
              <code className="font-mono">
                <Var>{convertedResult.previousWorkspaceRoot}</Var>
              </code>
              , so move it if you want to keep that history under the new path.
            </T>
          </p>
        </div>
      ) : null}
      <SettingsRow
        {...(isFirst ? containerLayoutRow : { title: containerLayoutRow.title })}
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
      {showConvertRow ? (
        <SettingsRow
          {...(isFirst ? convertContainerLayoutRow : { title: convertContainerLayoutRow.title })}
          description={gt`Moves this checkout into a main folder, creates a sibling worktrees folder and t3.json, repairs linked worktrees, and updates the project path.`}
          status={
            !canConvert ? gt`This connection cannot convert the repository layout.` : undefined
          }
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={!canConvert || converting || query.isPending}
              onClick={() => setConfirmConvertOpen(true)}
            >
              <T>Convert…</T>
            </Button>
          }
        />
      ) : null}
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
      <AlertDialog
        open={confirmConvertOpen}
        onOpenChange={(open) => {
          if (!open && !converting) setConfirmConvertOpen(false);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Convert to container layout?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This moves{" "}
                <code className="font-mono">
                  <Var>{member.workspaceRoot}</Var>
                </code>{" "}
                into{" "}
                <code className="font-mono">
                  <Var>{targetMainPath}</Var>
                </code>
                , creates sibling <code className="font-mono">worktrees/</code> and{" "}
                <code className="font-mono">t3.json</code>, repairs linked worktrees, and updates
                this project's path in T3 Code. Every worktree must be clean with no running
                threads, and you should close editors, terminals, and dev servers open on the old
                path first.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={converting}
              render={<Button variant="outline" disabled={converting} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            <Button disabled={converting} onClick={() => void runConvert()}>
              {converting ? <Spinner size="sm" /> : null}
              <T>Convert</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}
