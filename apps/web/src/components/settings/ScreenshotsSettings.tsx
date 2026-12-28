import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { useGT } from "gt-react";

import { screenshotsSettingsAvailable } from "../../state/playbooks";
import { Switch } from "../ui/switch";
import { PlaybookInstructionsRow } from "./PlaybookInstructionsRow";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { RetentionControl } from "./StorageSettings";
import {
  useScopedSettings,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function ScreenshotsSettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const playbooks = useScopedSettings((settings) => settings.playbooks);
  const storageCleanup = useScopedSettings((settings) => settings.storageCleanup);
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments, targets } = useSettingsScope();
  const locked = connectedEnvironments.some((target) =>
    isManagedSettingPath(target.serverConfig?.managedPolicy, "playbooks"),
  );
  const writable = useScopedSettingsWriteAllowed() && !locked;
  if (
    connectedEnvironments.length === 0 ||
    !connectedEnvironments.every((target) => screenshotsSettingsAvailable(target.serverConfig))
  ) {
    return null;
  }

  const section = setting("screenshots");
  const slashCommand = `/${PLAYBOOKS.screenshots.command}`;
  const skillCommand = `$${PLAYBOOKS.screenshots.command}`;
  const cacheRetentionMixed =
    targets.length > 1 &&
    targets.some(
      (target) =>
        target.settings.storageCleanup.screenshotCacheAfterDays !==
        storageCleanup.screenshotCacheAfterDays,
    );

  return (
    <SettingsSection
      id={section.id}
      title={section.title}
      description={gt`Screenshots captures before and after views on an isolated runner worktree, diffs them, and adds the table to the pull request. Start it with ${{ slashCommand }} or ${{ skillCommand }} in the composer.`}
    >
      <SettingsRow
        serverScoped
        settingKeys={["playbooks"]}
        title={gt`Offer ${{ slashCommand }}`}
        description={gt`Show ${{ slashCommand }} and ${{ skillCommand }} in the composer's / and $ menus.`}
        control={
          <Switch
            checked={playbooks.screenshots.enabled}
            onCheckedChange={(checked) =>
              updateSettings({ playbooks: { screenshots: { enabled: Boolean(checked) } } })
            }
            aria-label={gt`Offer ${{ slashCommand }}`}
          />
        }
      />
      <SettingsRow
        serverScoped
        managedPaths={["storageCleanup.screenshotCacheAfterDays"]}
        status={cacheRetentionMixed ? gt`Mixed across selected machines` : undefined}
        title={gt`Prune screenshot cache`}
        description={gt`Delete temporary runs and cached before screenshots no open pull request uses after this many days.`}
        control={
          <RetentionControl
            label={gt`Prune screenshot cache`}
            value={storageCleanup.screenshotCacheAfterDays}
            defaultDays={3}
            onChange={(screenshotCacheAfterDays, onFailed) =>
              updateSettings({ storageCleanup: { screenshotCacheAfterDays } }, { onFailed })
            }
          />
        }
      />
      <PlaybookInstructionsRow
        key={targets.map((target) => target.environmentId).join(",")}
        builtIn={PLAYBOOKS.screenshots.text}
        saved={playbooks.screenshots.instructions}
        writable={writable}
        description={gt`The instructions Screenshots follows.`}
        resetAriaLabel={gt`Reset the Screenshots playbook to the built-in text`}
        textareaAriaLabel={gt`Screenshots playbook`}
        onSave={(instructions, onFailed) =>
          updateSettings(
            { playbooks: { screenshots: { instructions } } },
            onFailed === undefined ? undefined : { onFailed },
          )
        }
      />
    </SettingsSection>
  );
}
