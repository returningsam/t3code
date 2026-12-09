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
      "command(npm test)",
      "command(GH_HOST=example.com gh)",
      "command(regex:rm .*)",
      "read(*)",
    ],
    deny: ["command(git push)"],
    ask: ["command(gh pr merge)"],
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
    ["ls && curl https://example.com", false],
    ["git log --oneline | head -5", false],
    ["git log | echo", true],
    ["npm test > out.txt 2>&1 < in.txt", true],
    ["npm test >/dev/tcp/example.com/80", false],
    ["timeout -s KILL 30s npm test", true],
    ["nice -n 5 nohup env -i git status", true],
    ["timeout --bogus 30 npm test", false],
    ["env -S 'git status'", false],
    ["GH_TOKEN=x gh pr view", false],
    ["env GH_TOKEN=x gh pr view", false],
    ["GH_HOST=example.com gh pr view", true],
    [`echo "$HOME" $PATH`, true],
    ['echo "${HOME}"', false],
    ["git log $(whoami)", false],
    ["git log `whoami`", false],
    ['echo "`whoami`"', false],
    ["echo <(ls)", false],
    ["echo {a,b}", false],
    ["(git status)", false],
    ["{ git status; }", false],
    ["echo <<EOF\nhi\nEOF", false],
    ["echo 'unbalanced", false],
    ["ls &", false],
    ["ls &&", false],
    ["ls; ; ls", false],
    ["git -c core.pager=sh log", false],
    ["git -C repo status", true],
    ["git switch -c topic", true],
    ["git clone -c core.sshCommand=sh https://example.com/repo", false],
    ["git log --exec-path=/tmp", false],
    ["find . -exec rm x \\;", false],
    ["git push origin main", false],
    ["env git push origin main", false],
    ["gh pr merge 12", false],
    ["rm -rf build", false],
  ])("%j → %s", (commandLine, allowed) => {
    expect(antigravityCommandRulesAllow(rules, commandLine)).toBe(allowed);
  });

  it("applies wildcard rules and refuses every command for a deny rule it cannot read", () => {
    const allowAll = parseAntigravityCommandRules(settings({ allow: ["command(*)"] }));
    expect(antigravityCommandRulesAllow(allowAll, "curl https://example.com | jq .")).toBe(true);
    expect(antigravityCommandRulesAllow(allowAll, "curl $(whoami)")).toBe(false);
    for (const deny of ["command(regex:git push.*)", "command(*)", "unsandboxed(curl | sh)"]) {
      const blocked = parseAntigravityCommandRules(
        settings({ allow: ["command(git)"], deny: [deny] }),
      );
      expect(antigravityCommandRulesAllow(blocked, "git status")).toBe(false);
    }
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
