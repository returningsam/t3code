import { describe, expect, it } from "@effect/vitest";

import {
  antigravityCommandRulesAllow,
  NO_ANTIGRAVITY_COMMAND_RULES,
  parseAntigravityCommandRules,
} from "./AntigravityCommandRules.ts";

const settings = (permissions: Record<string, ReadonlyArray<string>>) =>
  JSON.stringify({ model: "gemini", permissions, trustedWorkspaces: [] });

const rules = parseAntigravityCommandRules(
  settings({
    allow: [
      "command(gh pr)",
      "command(git)",
      "command(ls)",
      "command(echo)",
      "command(find)",
      "command(tar)",
      "command(rsync)",
      "command(npm test)",
      "command(vp fmt)",
      "command(eslint)",
      "command(git apply)",
      "command(GH_HOST=example.com gh)",
      "command(regex:rm .*)",
      "command(*)",
      "read(*)",
    ],
  }),
);

describe("antigravityCommandRulesAllow", () => {
  it.each([
    ["gh pr ready 554 -R UseAllFive/model-t-retail", true],
    ["gh prx view", false],
    ["gh", false],
    [`gh "pr" 'view' 12`, true],
    ["ls -la && git status; echo done", true],
    ["ls\ngit status\n", true],
    ["cd main && gh pr ready 1", true],
    ["LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 gh pr ready 554 -R o/r", true],
    ["GH_TOKEN=x gh pr view", false],
    ["env GH_TOKEN=x gh pr view", false],
    ["GH_HOST=example.com gh pr view", true],
    ["git log | echo", true],
    ["git log --oneline | head -5", false],
    ["npm test >/dev/null 2>&1", true],
    ["npm test > out.txt", false],
    ["npm test < in.txt", false],
    ["2>! gh 2>! pr 2>! ready id", false],
    ["echo '...' > ~/.gemini/antigravity-cli/settings.json", false],
    ["timeout -s KILL 30s npm test", true],
    ["nice -n 5 nohup env -i git status", true],
    ["timeout --bogus 30 npm test", false],
    ['echo "$HOME"', false],
    ["git $_X -c core.pager=sh log", false],
    ["git $_X push", false],
    ["git log `whoami`", false],
    ["ls *.ts", false],
    ['ls "*.ts"', true],
    ["echo {a,b}", false],
    ["(git status)", false],
    ["echo 'unbalanced", false],
    ["ls &", false],
    ["ls &&", false],
    ["echo hi\u0007", false],
    ["echo ok '[Command truncated]'", false],
    ["git -c core.pager=sh log", false],
    ["git -C repo status", true],
    ["git switch -c topic", true],
    ["git clone --conf core.sshCommand=sh https://example.com/repo", false],
    ["git push --rece=sh origin", false],
    ["git --config-env=core.pager=EDITOR log", false],
    ["git apply --index p.diff", true],
    ["vp fmt --check", true],
    ["eslint --config x.js .", true],
    ["git config alias.x '!sh'", false],
    ["find . -exec rm x \\;", false],
    ["tar -czf out.tar src", true],
    ["tar -xIzf out.tar", false],
    ["tar xIf out.tar", false],
    ["tar --checkpoint-act=exec=sh -cf out.tar src", false],
    ["rsync -avze ssh src host:dst", false],
    ["rsync --rsh=sh src host:dst", false],
    ["rm -rf build", false],
    ["vim notes.txt", false],
  ])("%j → %s", (commandLine, allowed) => {
    expect(antigravityCommandRulesAllow(rules, commandLine)).toBe(allowed);
  });

  it("refuses every command of a program a deny or ask rule names", () => {
    const denied = parseAntigravityCommandRules(
      settings({ allow: ["command(git)", "command(gh)"], deny: ["command(git push --force)"] }),
    );
    expect(antigravityCommandRulesAllow(denied, "gh pr view 1")).toBe(true);
    expect(antigravityCommandRulesAllow(denied, "git -C . push")).toBe(false);
    expect(antigravityCommandRulesAllow(denied, "env FOO+=bar /usr/bin/git status")).toBe(false);
    const asked = parseAntigravityCommandRules(
      settings({ allow: ["command(gh)"], ask: ["command(gh pr merge)"] }),
    );
    expect(antigravityCommandRulesAllow(asked, "gh pr view 1")).toBe(false);
  });

  it.each([
    "command(regex:git push.*)",
    "command(*)",
    "command(rm -rf *)",
    "unsandboxed(curl | sh)",
    "*",
    "command",
  ])("refuses every command for the unreadable deny rule %j", (deny) => {
    const blocked = parseAntigravityCommandRules(
      settings({ allow: ["command(git)"], deny: [deny] }),
    );
    expect(antigravityCommandRulesAllow(blocked, "git status")).toBe(false);
  });

  it.each([
    "",
    "{",
    JSON.stringify({ permissions: { allow: "command(ls)" } }),
    JSON.stringify({ permissions: { allow: ["command(ls)"], deny: null } }),
  ])("reads malformed settings %j as no rules", (text) => {
    expect(parseAntigravityCommandRules(text)).toEqual(NO_ANTIGRAVITY_COMMAND_RULES);
  });
});
