import {
  isManagedSettingPath,
  MAX_COORDINATE_CONCURRENCY,
  MAX_COORDINATE_MAX_FIX_ROUNDS,
  MIN_COORDINATE_CONCURRENCY,
  MIN_COORDINATE_MAX_FIX_ROUNDS,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { coordinateSettingsAvailable } from "../../state/coordinate";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

function CoordinateCountField({
  label,
  value,
  min,
  max,
  disabled,
  onCommit,
}: {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly disabled: boolean;
  readonly onCommit: (value: number, onFailed: () => void) => void;
}) {
  const gt = useGT();
  const [revision, setRevision] = useState(0);
  return (
    <NumberField
      key={`${value}:${revision}`}
      defaultValue={value}
      min={min}
      max={max}
      step={1}
      size="sm"
      className="w-28"
      disabled={disabled}
      onValueCommitted={(next) => {
        const rounded = next === null ? value : Math.min(max, Math.max(min, Math.round(next)));
        if (rounded === value) {
          if (next !== value) setRevision((current) => current + 1);
          return;
        }
        onCommit(rounded, () => setRevision((current) => current + 1));
      }}
    >
      <NumberFieldGroup>
        <NumberFieldDecrement aria-label={gt`Decrease ${{ label }}`} />
        <NumberFieldInput aria-label={label} onKeyDown={commitNumberFieldOnEnter} />
        <NumberFieldIncrement aria-label={gt`Increase ${{ label }}`} />
      </NumberFieldGroup>
    </NumberField>
  );
}

export function CoordinateSettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const coordinate = useScopedSettings((settings) => settings.coordinate);
  const workflowsEnabled = useScopedSettings((settings) => settings.workflowsEnabled);
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const locked = connectedEnvironments.some((target) =>
    isManagedSettingPath(target.serverConfig?.managedPolicy, "coordinate"),
  );
  const writable = useScopedSettingsWriteAllowed() && !locked;
  if (
    connectedEnvironments.length === 0 ||
    !connectedEnvironments.every((target) => coordinateSettingsAvailable(target.serverConfig))
  )
    return null;

  const section = setting("coordinate");
  const slashCommand = "/coordinate";
  const skillCommand = "$coordinate";
  const concurrencyLabel = gt`Default concurrency`;
  const maxFixRoundsLabel = gt`Max automatic fix rounds`;

  return (
    <SettingsSection
      id={section.id}
      title={section.title}
      description={gt`Coordinate turns a request into a plan of pull requests, runs each one in its own worktree thread, and follows them until merge. Start it with ${{ slashCommand }} or ${{ skillCommand }} in the composer.`}
    >
      <SettingsRow
        serverScoped
        settingKeys={["coordinate"]}
        title={gt`Offer ${{ slashCommand }}`}
        description={gt`Show ${{ slashCommand }} and ${{ skillCommand }} in the composer's / and $ menus.`}
        control={
          <Switch
            checked={coordinate.enabled}
            onCheckedChange={(checked) =>
              updateSettings({ coordinate: { enabled: Boolean(checked) } })
            }
            aria-label={gt`Offer ${{ slashCommand }}`}
          />
        }
      >
        {workflowsEnabled ? null : (
          <p className="pt-1 pb-2 text-xs text-muted-foreground">
            {gt`Turn on Workflows in Labs settings to load the built-in Coordinate workflow and show it in the composer.`}
          </p>
        )}
      </SettingsRow>
      <SettingsRow
        serverScoped
        settingKeys={["coordinate"]}
        title={concurrencyLabel}
        description={gt`Maximum pull request threads working at the same time in a Coordinate run.`}
        control={
          <CoordinateCountField
            label={concurrencyLabel}
            value={coordinate.concurrency}
            min={MIN_COORDINATE_CONCURRENCY}
            max={MAX_COORDINATE_CONCURRENCY}
            disabled={!writable}
            onCommit={(concurrency, onFailed) =>
              updateSettings({ coordinate: { concurrency } }, { onFailed })
            }
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["coordinate"]}
        title={maxFixRoundsLabel}
        description={gt`How many times Coordinate asks a pull request thread to fix failing checks or merge conflicts before escalating to you.`}
        control={
          <CoordinateCountField
            label={maxFixRoundsLabel}
            value={coordinate.maxFixRounds}
            min={MIN_COORDINATE_MAX_FIX_ROUNDS}
            max={MAX_COORDINATE_MAX_FIX_ROUNDS}
            disabled={!writable}
            onCommit={(maxFixRounds, onFailed) =>
              updateSettings({ coordinate: { maxFixRounds } }, { onFailed })
            }
          />
        }
      />
    </SettingsSection>
  );
}
