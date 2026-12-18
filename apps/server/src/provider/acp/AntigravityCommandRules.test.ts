import { describe, expect, it } from "@effect/vitest";

import {
  antigravityCommandRulesAllow,
  antigravityHeavyQueueRerun,
  antigravityUnqueuedHeavyCommand,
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

  const pushRules = parseAntigravityCommandRules(
    settings({
      allow: [
        "command(git push)",
        "command(printf)",
        "command(true)",
        "command(yes)",
        "command(GIT_SSH=/bin/ssh git push)",
      ],
    }),
  );
  const lock = "lockf -k /tmp/heavy-jobs.lock";
  it.each([
    ["t3 run --queue heavy -- git -C /repo/main push origin HEAD:topic", true],
    ["t3 --log-level info run --queue heavy -- git push", true],
    ["t3 --log-level=debug run --queue=heavy -- git push", true],
    ["t3 run --queue=heavy --fg --base-dir /tmp/t3 -- nice -n 5 git push", true],
    ["t3 run --fg --base-dir=/tmp/t3 --queue heavy -- git push", true],
    ["t3 run --queue heavy --fg -- git push", true],
    ["t3 run --queue heavy git push", true],
    [`${lock} env HEAVY_JOBS_LOCKED=1 VITEST_MAX_WORKERS=2 git push origin HEAD:topic`, true],
    [`${lock} env HEAVY_JOBS_LOCKED=1 t3 run --queue heavy -- git push`, true],
    ["wt heavy -- git push", false],
    ["wt heavy git push", false],
    [`${lock} env HEAVY_JOBS_LOCKED=1 wt heavy -- git push`, false],
    ["t3 run --queue heavy", false],
    ["t3 run -- git push", false],
    ["t3 run --queue other -- git push", false],
    ["t3 run --queue heavy --status", false],
    ["t3 --port 3773 run --queue heavy -- git push", false],
    ["t3 --log-level info run --queue heavy -- rm -rf x", false],
    ["t3 run --queue heavy --bogus -- git push", false],
    ["t3 run --queue heavy --base-dir -- git push", false],
    ["t3 run --queue heavy --fg true -- rm -rf x", false],
    ["t3 run --queue heavy --fg yes -- rm -rf x", false],
    ["t3 run --queue heavy --fg git push", false],
    ["t3 run --queue heavy -- rm -rf x", false],
    ["t3 run --queue heavy -- zsh script.sh", false],
    ["t3 run --queue heavy -- zsh -c 'git push'", false],
    ["t3 run --queue heavy -- git push > out.txt", false],
    ["t3 run --queue heavy -- LANG=/evil git push", false],
    ["t3 run --queue heavy -- GIT_SSH=/bin/ssh git push", false],
    ["LANG='path[$(sh)]' t3 run --queue heavy --fg -- printf %d LANG", false],
    ["./t3 run --queue heavy -- git push", false],
    ["t3 worktree new -- git push", false],
    ["lockf /tmp/heavy-jobs.lock git push", false],
    ["lockf -k /tmp/other.lock git push", false],
    [`${lock} rm -rf x`, false],
    [`${lock} env HEAVY_JOBS_LOCKED=x git push`, false],
    [`${lock} env VITEST_MAX_WORKERS= git push`, false],
    [`${lock} env VITEST_MAX_WORKERS=2 GIT_SSH_COMMAND=sh git push`, false],
    ["'LANG=/evil' git push", false],
    ["git -C a -C b push", true],
    ["git -C repo status", false],
    ["git -C repo", false],
    ["git -C push", false],
    ["git -C repo -c core.sshCommand=y push", false],
    ["git -c core.sshCommand=y -C repo push", false],
    ["git -C repo --config-env=core.sshCommand=Y push", false],
    ["git -C repo --exec-path=/evil push", false],
    ["git -C repo --git-dir=/evil push", false],
    ["git -C repo --work-tree /evil push", false],
  ])("with narrow rules, %j → %s", (commandLine, allowed) => {
    expect(antigravityCommandRulesAllow(pushRules, commandLine)).toBe(allowed);
  });

  it("refuses every command of a program a deny or ask rule names", () => {
    const denied = parseAntigravityCommandRules(
      settings({ allow: ["command(git)", "command(gh)"], deny: ["command(git push --force)"] }),
    );
    expect(antigravityCommandRulesAllow(denied, "gh pr view 1")).toBe(true);
    expect(antigravityCommandRulesAllow(denied, "git -C . push")).toBe(false);
    expect(antigravityCommandRulesAllow(denied, "t3 run --queue heavy -- git status")).toBe(false);
    expect(
      antigravityCommandRulesAllow(denied, "t3 --log-level info run --queue heavy -- git status"),
    ).toBe(false);

    const t3Allowed = parseAntigravityCommandRules(settings({ allow: ["command(t3)"] }));
    expect(antigravityCommandRulesAllow(t3Allowed, "t3 run --queue heavy --status")).toBe(true);
    expect(antigravityCommandRulesAllow(t3Allowed, "t3 run --queue heavy --status --json")).toBe(
      true,
    );
    expect(
      antigravityCommandRulesAllow(t3Allowed, "t3 --log-level info run --queue heavy --status"),
    ).toBe(true);
    expect(
      antigravityCommandRulesAllow(t3Allowed, "t3 run --queue heavy --status -- rm -rf x"),
    ).toBe(false);
    expect(
      antigravityCommandRulesAllow(t3Allowed, "t3 --log-level info run --queue heavy -- rm -rf x"),
    ).toBe(false);
    expect(
      antigravityCommandRulesAllow(t3Allowed, "t3 --port 3773 run --queue heavy -- rm -rf x"),
    ).toBe(false);
    expect(antigravityCommandRulesAllow(t3Allowed, "t3 worktree new run")).toBe(true);
    expect(
      antigravityCommandRulesAllow(
        denied,
        "lockf -k /tmp/heavy-jobs.lock env VITEST_MAX_WORKERS=2 git status",
      ),
    ).toBe(false);
    expect(antigravityCommandRulesAllow(denied, "env FOO+=bar /usr/bin/git status")).toBe(false);
    const asked = parseAntigravityCommandRules(
      settings({ allow: ["command(gh)"], ask: ["command(gh pr merge)"] }),
    );
    expect(antigravityCommandRulesAllow(asked, "gh pr view 1")).toBe(false);
    const t3WrapperDenied = parseAntigravityCommandRules(
      settings({ allow: ["command(git)"], deny: ["command(t3)"] }),
    );
    expect(
      antigravityCommandRulesAllow(t3WrapperDenied, "nice t3 run --queue heavy -- git push"),
    ).toBe(false);
    const trueAllowed = parseAntigravityCommandRules(
      settings({ allow: ["command(true)"], deny: ["command(rm)"] }),
    );
    expect(
      antigravityCommandRulesAllow(trueAllowed, "t3 run --queue heavy --fg true -- rm -rf x"),
    ).toBe(false);
    const wtAllowed = parseAntigravityCommandRules(
      settings({ allow: ["command(wt)"], deny: ["command(rm)"] }),
    );
    expect(antigravityCommandRulesAllow(wtAllowed, "wt heavy -- rm -rf x")).toBe(false);
    expect(antigravityCommandRulesAllow(wtAllowed, "wt track")).toBe(true);
    const wtHeavyAllowed = parseAntigravityCommandRules(settings({ allow: ["command(wt heavy)"] }));
    expect(antigravityCommandRulesAllow(wtHeavyAllowed, "wt heavy -- rm -rf x")).toBe(false);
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

describe("antigravityUnqueuedHeavyCommand", () => {
  it.each([
    "vp run check:changed",
    "./node_modules/.bin/vp run --no-cache --filter t3 typecheck",
    "vp test",
    "cd /repo && ng test --watch=false 2>&1 | tail -50",
    "npx ng build",
    "next build",
    "tsc --noEmit -p tsconfig.json",
    "pnpm exec tsgo --noEmit",
    "pnpm --filter web test",
    "npm run lint",
    "yarn validate",
    "bun test",
    "turbo run build",
    "nx run-many -t test",
    "make check",
    "cargo test",
    "jest",
    "t3 run -- vp test",
    "lockf /tmp/heavy-jobs.lock vp test",
    "vitest run a.test.ts b.test.ts c.test.ts",
  ])("declines %s", (line) => {
    expect(antigravityUnqueuedHeavyCommand(line)).toBe(true);
  });

  it.each([
    "t3 run --queue heavy -- vp run check:changed",
    "~/.t3/bin/t3 run --queue=heavy -- sh -c 'vp test'",
    "lockf -k /tmp/heavy-jobs.lock vp run typecheck",
    "HEAVY_JOBS_LOCKED=1 pnpm test",
    "vp test run src/a.test.ts",
    "vitest run src/a.test.ts src/b.test.ts",
    "vp run dev",
    "next dev",
    "pnpm add -D vitest",
    "pnpm install",
    "git push origin HEAD:feat/x",
    'gh pr create --body "Verification: vp run typecheck; pnpm test"',
    "tsc -p tsconfig.json",
    "gh pr create --body-file - <<'EOF'\nvitest run passes\nEOF",
    "pnpm --filter web add -D vitest",
    "vitest --version",
    "ng test --include=src/app/a.spec.ts",
    "cargo fmt",
  ])("leaves %s alone", (line) => {
    expect(antigravityUnqueuedHeavyCommand(line)).toBe(false);
  });
});

describe("antigravityHeavyQueueRerun", () => {
  it("queues each heavy command in place, and only for a line that does nothing else", () => {
    expect(antigravityHeavyQueueRerun("vp run typecheck")).toBe(
      "t3 run --queue heavy -- vp run typecheck",
    );
    expect(antigravityHeavyQueueRerun("cd /repo && vp test 2>&1 | tail -50")).toBe(
      "cd /repo && t3 run --queue heavy -- vp test 2>&1 | tail -50",
    );
    expect(antigravityHeavyQueueRerun("rm -rf dist && pnpm test")).toBeUndefined();
    expect(antigravityHeavyQueueRerun("vp test run a.test.ts")).toBeUndefined();
    expect(antigravityHeavyQueueRerun("cd /repo && vp test", "/home/me/.t3/bin/t3")).toBe(
      "cd /repo && /home/me/.t3/bin/t3 run --queue heavy -- vp test",
    );
  });
});

describe("T3 Code's t3 launcher in allow rules", () => {
  const vpRules = parseAntigravityCommandRules(
    JSON.stringify({ permissions: { allow: ["command(vp)"] } }),
  );
  const launchers = ["/home/me/.t3/bin/t3", "~/.t3/bin/t3"];

  it("reads the launcher's own paths as `t3`, and no other `t3`", () => {
    for (const launcher of launchers) {
      expect(
        antigravityCommandRulesAllow(
          vpRules,
          `cd /repo && ${launcher} run --queue heavy -- vp test`,
          launchers,
        ),
      ).toBe(true);
    }
    expect(
      antigravityCommandRulesAllow(vpRules, "/home/me/.t3/bin/t3 run --queue heavy -- vp test"),
    ).toBe(false);
    expect(
      antigravityCommandRulesAllow(vpRules, "./t3 run --queue heavy -- vp test", launchers),
    ).toBe(false);
  });
});
