import { useGT } from "gt-react";

import { AgentRoutingSettings } from "./AgentRoutingSettings";
import { CleanSettings } from "./CleanSettings";
import { CoordinateSettings } from "./CoordinateSettings";
import { HeavyQueueSettings } from "./HeavyQueueSettings";
import { ImplementSettings } from "./ImplementSettings";
import { PlaybookSkillsSettings } from "./PlaybookSkillsSettings";
import { ProjectContainerLayoutSettings } from "./ProjectContainerLayoutSettings";
import { ReviewSettings } from "./ReviewSettings";
import { ScopedSwitch } from "./ScopedSwitch";
import { ScreenshotsSettings } from "./ScreenshotsSettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** The Labs switch for the worktree workflow, with each of its features' settings nested under it. */
export function WorktreeWorkflowSettings() {
  const searchableSetting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const enabled = useScopedSettings((settings) => settings.worktreeWorkflowEnabled);
  const anyConnectedEnabled = connectedEnvironments.some(
    (environment) => environment.serverConfig?.settings.worktreeWorkflowEnabled === true,
  );
  const anyPlaybookSkills = connectedEnvironments.some(
    (environment) => environment.serverConfig?.environment.capabilities.playbookSkills === true,
  );
  const showFeatures = enabled || anyConnectedEnabled;
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsSection id="worktree-workflow" title={gt`Worktree workflow`}>
      <SettingsRow
        serverScoped
        {...searchableSetting("worktree-workflow-tools")}
        settingKeys={["worktreeWorkflowEnabled"]}
        description={gt`Role-based agent routing, the container worktree layout, the shared heavy-job queue, PR outcomes on the Usage page, and the /implement, /herd-review, /screenshots, /coordinate and /clean commands. Off keeps the standard behavior.`}
        control={
          <ScopedSwitch
            settingKeys={["worktreeWorkflowEnabled"]}
            checked={enabled}
            onCheckedChange={(checked) =>
              updateSettings({ worktreeWorkflowEnabled: Boolean(checked) })
            }
            aria-label={gt`Worktree workflow tools`}
          />
        }
      />
      {showFeatures || anyPlaybookSkills ? (
        // Sibling of the switch row so read-only scopes do not make nested groups inert.
        // Hidden while empty: with the switch off, only installed playbook skills show here.
        <div className="px-3 py-3 has-[>:empty]:hidden sm:px-4">
          <div className="space-y-6 border-l-2 border-border/60 ps-3">
            {enabled ? <AgentRoutingSettings /> : null}
            {showFeatures ? (
              <>
                <ProjectContainerLayoutSettings />
                <HeavyQueueSettings />
              </>
            ) : null}
            {enabled ? (
              <>
                <ImplementSettings />
                <ReviewSettings />
                <ScreenshotsSettings />
                <CoordinateSettings />
                <CleanSettings />
              </>
            ) : null}
            <PlaybookSkillsSettings />
          </div>
        </div>
      ) : null}
    </SettingsSection>
  );
}
