import { render } from "../../../test/render";
import { RegistryProvider } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

const ENV_ID = EnvironmentId.make("env-shots");

const state = vi.hoisted(() => ({
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  screenshotsCapability: true,
  update: vi.fn(),
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: () => new Set([ENV_ID]),
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const environment = {
      environmentId: ENV_ID,
      label: "Local",
      serverConfig: {
        settings: state.settings,
        environment: {
          capabilities: {
            playbooks: true,
            screenshots: state.screenshotsCapability,
          },
        },
      },
    };
    return {
      scope: { kind: "environment", environmentIds: [ENV_ID] },
      environment,
      environments: [environment],
      connectedEnvironments: [environment],
      targets: [{ environmentId: ENV_ID, settings: state.settings }],
      target: { environmentId: ENV_ID, settings: state.settings },
    };
  }) as never,
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: ((selector?: (settings: typeof DEFAULT_SERVER_SETTINGS) => unknown) =>
    selector ? selector(state.settings) : state.settings) as never,
  useScopedSettingsWriteAllowed: () => true,
  useUpdateScopedSettings: () => state.update,
}));

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsSection: ({
    title,
    description,
    children,
  }: {
    title: ReactNode;
    description?: ReactNode;
    children: ReactNode;
  }) => (
    <section>
      <h2>{title}</h2>
      {description && <p>{description}</p>}
      {children}
    </section>
  ),
  SettingsRow: ({
    title,
    description,
    control,
    resetAction,
    children,
  }: {
    title: ReactNode;
    description?: ReactNode;
    control?: ReactNode;
    resetAction?: ReactNode;
    children?: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {description && <div>{description}</div>}
      {resetAction}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: ({ ariaLabel, onClick }: { ariaLabel: string; onClick: () => void }) => (
    <button type="button" aria-label={ariaLabel} onClick={onClick}>
      Reset
    </button>
  ),
}));

import { ScreenshotsSettings } from "./ScreenshotsSettings";

function setup(overrides?: {
  readonly worktreeWorkflowEnabled?: boolean;
  readonly screenshotsCapability?: boolean;
  readonly screenshotCacheAfterDays?: number | null;
  readonly enabled?: boolean;
  readonly instructions?: string | null;
}) {
  state.screenshotsCapability = overrides?.screenshotsCapability ?? true;
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    worktreeWorkflowEnabled: overrides?.worktreeWorkflowEnabled ?? true,
    storageCleanup: {
      ...DEFAULT_SERVER_SETTINGS.storageCleanup,
      screenshotCacheAfterDays:
        overrides?.screenshotCacheAfterDays === undefined ? 3 : overrides.screenshotCacheAfterDays,
    },
    playbooks: {
      ...DEFAULT_SERVER_SETTINGS.playbooks,
      screenshots: {
        enabled: overrides?.enabled ?? true,
        instructions: overrides?.instructions ?? null,
      },
    },
  };
  state.update.mockReset();
}

const panel = () => (
  <RegistryProvider>
    <ScreenshotsSettings />
  </RegistryProvider>
);

it("hides Screenshots settings when capability or worktree workflow is off", async () => {
  setup({ screenshotsCapability: false });
  await using hiddenNoCap = await render(panel());
  await expect
    .element(hiddenNoCap.getByRole("heading", { name: "Screenshots" }))
    .not.toBeInTheDocument();

  setup({ worktreeWorkflowEnabled: false });
  await using hiddenOff = await render(panel());
  await expect
    .element(hiddenOff.getByRole("heading", { name: "Screenshots" }))
    .not.toBeInTheDocument();
});

it("updates Offer /screenshots, cache retention (defaulting to 3 days), and playbook text", async () => {
  setup({ screenshotCacheAfterDays: null });
  await using screen = await render(panel());

  await expect.element(screen.getByRole("heading", { name: "Screenshots" })).toBeVisible();

  // Toggle Offer /screenshots off.
  const offerSwitch = screen.getByRole("switch", { name: "Offer /screenshots" });
  await expect.element(offerSwitch).toBeChecked();
  await userEvent.click(offerSwitch);
  expect(state.update).toHaveBeenCalledWith({
    playbooks: { screenshots: { enabled: false } },
  });

  // Re-enable Prune screenshot cache from off and commit the default of 3 days.
  state.update.mockReset();
  const pruneSwitch = screen.getByRole("switch", { name: "Prune screenshot cache" });
  await expect.element(pruneSwitch).not.toBeChecked();
  await userEvent.click(pruneSwitch);
  const daysInput = screen.getByLabelText("Prune screenshot cache in days");
  await expect.element(daysInput).toHaveValue("3");
  await userEvent.keyboard("{Enter}");
  expect(state.update).toHaveBeenCalledWith(
    { storageCleanup: { screenshotCacheAfterDays: 3 } },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );

  // Edit and save custom playbook text.
  state.update.mockReset();
  const textarea = screen.getByLabelText("Screenshots playbook");
  await expect.element(textarea).toHaveValue(PLAYBOOKS.screenshots.text);
  await userEvent.fill(textarea, "# Custom screenshots instructions");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(state.update).toHaveBeenCalledWith(
    { playbooks: { screenshots: { instructions: "# Custom screenshots instructions" } } },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );
});
