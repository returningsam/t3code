// @effect-diagnostics nodeBuiltinImport:off
import { afterAll, describe, expect, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { antigravityFileRulesAllow, parseAntigravityFileRules } from "./AntigravityFileRules.ts";

const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agy-file-rules-"));
afterAll(() => NodeFS.rmSync(base, { recursive: true, force: true }));
const at = (path: string) => `${base}/${path}`;
for (const folder of ["shots/private", "shots2", "outside/sub", ".gemini/config"]) {
  NodeFS.mkdirSync(at(folder), { recursive: true });
}
NodeFS.writeFileSync(at("outside/file.md"), "");
NodeFS.symlinkSync(at("shots"), at("alias"));
NodeFS.symlinkSync(at("outside"), at("shots/out"));
NodeFS.symlinkSync(at("outside/sub"), at("shots/sub"));
NodeFS.symlinkSync(at("outside/file.md"), at("shots/link.md"));
NodeFS.symlinkSync(at("outside/missing.md"), at("shots/dangling.md"));

type ToolCall = EffectAcpSchema.RequestPermissionRequest["toolCall"];

const parse = (permissions: Record<string, ReadonlyArray<string>>) =>
  parseAntigravityFileRules(JSON.stringify({ permissions }), at(".gemini"));

/** The shape agy 1.5.29 sends for `write_file` and `edit_file`. */
const edit = (path: string, overrides: Partial<ToolCall> = {}): ToolCall => ({
  toolCallId: "call-1",
  title: "File",
  kind: "edit",
  status: "pending",
  locations: [{ path }],
  rawInput: { Path: path, Target: "one", Replacement: "uno" },
  content: [{ type: "diff", path, oldText: "one", newText: "uno" }],
  ...overrides,
});

describe("antigravityFileRulesAllow", () => {
  const rules = parse({ allow: [`write_file(${at("shots")})`] });

  it.each([
    ["shots/new/deep.md", true],
    ["alias/new.md", true],
    ["shots/../shots/a.md", true],
    ["shots2/a.md", false],
    ["shots/../outside/a.md", false],
    ["shots/out/a.md", false],
    ["shots/link.md", false],
    ["shots/dangling.md", false],
    // The system reads this as outside/a.md, and its text as shots/a.md.
    ["shots/sub/../a.md", false],
    // Only the text form reaches the link, because the folder before `..` does not exist.
    ["shots/missing/../out/a.md", false],
  ])("%s → %s", (path, allowed) => {
    expect(antigravityFileRulesAllow(rules, edit(at(path)))).toBe(allowed);
  });

  it("allows only a plain edit whose every path is known and covered", () => {
    const inside = at("shots/a.md");
    const outside = at("outside/a.md");
    const diff = (changes: unknown) =>
      ({ content: [{ type: "diff", changes }] }) as unknown as Partial<ToolCall>;
    for (const toolCall of [
      { toolCallId: "call-1", kind: "edit" } as const,
      edit(inside, { locations: [{ path: inside }, { path: outside }] }),
      edit(inside, { content: [{ type: "diff", path: outside, newText: "" }] }),
      edit(inside, { rawInput: { TargetFile: outside } }),
      edit(inside, { rawInput: { Path: inside, NewPaths: [outside] } }),
      edit(inside, { locations: [{ path: "" }] }),
      edit("a.md"),
      edit(inside, { kind: "delete" }),
      edit(inside, { kind: "move" }),
      edit(inside, { kind: "execute" }),
      edit(inside, diff([{ operation: "delete", path: inside }])),
      edit(inside, diff([{ operation: "move", oldPath: inside, path: at("shots/b.md") }])),
    ]) {
      expect(antigravityFileRulesAllow(rules, toolCall)).toBe(false);
    }
  });

  it.each(["write_file(*)", "write_file(/)", "write_file(//)", "write_file(shots)", "write_file"])(
    "ignores the allow rule %j",
    (rule) => {
      expect(antigravityFileRulesAllow(parse({ allow: [rule] }), edit(at("shots/a.md")))).toBe(
        false,
      );
    },
  );

  it("ranks deny and ask rules above allow", () => {
    const allow = [`write_file(${base})`];
    const target = edit(at("shots/private/a.md"));
    expect(antigravityFileRulesAllow(parse({ allow, deny: ["command(*)"] }), target)).toBe(true);
    for (const list of ["deny", "ask"] as const) {
      for (const rule of [
        `write_file(${at("shots/private")})`,
        `read_file(${at("alias/private")})`,
        `write_file(${at("shots/PRIVATE")})`,
        "write_file(/)",
        // Rules T3 cannot read.
        "write_file(*)",
        "write_file(secrets)",
        `write_file(${at("other/*.md")})`,
        `write_file(${at("shots/dangling.md")})`,
        "edit_file(/x)",
        "write_file",
        "*",
      ]) {
        expect(antigravityFileRulesAllow(parse({ allow, [list]: [rule] }), target)).toBe(false);
      }
    }
  });

  it("never covers the folder that holds agy's own rules", () => {
    const all = parse({ allow: [`write_file(${base})`] });
    expect(antigravityFileRulesAllow(all, edit(at(".gemini/config/hooks.json")))).toBe(false);
  });
});
