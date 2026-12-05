import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));

import { usageProviderKind } from "./usageProviders";

describe("usageProviderKind", () => {
  it("maps standard drivers, claudeAgent, and antigravityCli", () => {
    expect(usageProviderKind("codex")).toBe("codex");
    expect(usageProviderKind("claudeAgent")).toBe("claude");
    expect(usageProviderKind("antigravity")).toBe("antigravity");
    expect(usageProviderKind("antigravityCli")).toBe("antigravity");
    expect(usageProviderKind("unknownDriver")).toBeNull();
  });
});
