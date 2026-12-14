import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  discoverAgySkills,
  discoverAgySkillsFromCli,
  parseAgySkillsJson,
  rewriteAgySkillMentions,
} from "./skills.ts";

const encoder = new TextEncoder();

const readFixture = (name: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem.readFileString(
      yield* path.fromFileUrl(new URL(`./fixtures/${name}`, import.meta.url)),
    );
  });

const writeSkill = Effect.fnUntraced(function* (directory: string, frontmatter: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(directory, "SKILL.md"),
    `---\n${frontmatter}\n---\n\nBody.\n`,
  );
});

describe("discoverAgySkills", () => {
  it.effect("finds user, project, and plugin skills the way agy names them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = yield* fileSystem.makeTempDirectoryScoped();
      const config = path.join(home, ".gemini", "config");

      yield* writeSkill(
        path.join(config, "skills", "herd-review"),
        "name: herd-review\ndescription: >\n  Review a change\n  with subagents.",
      );
      yield* writeSkill(path.join(home, ".agents", "skills", "global-agent"), "name: global-agent");
      yield* writeSkill(path.join(cwd, ".agents", "skills", "herd-review"), "name: herd-review");
      yield* writeSkill(path.join(cwd, ".agents", "skills", "release"), "description: Ship it");
      yield* fileSystem.makeDirectory(path.join(cwd, ".agents", "skills", "notes"));

      const wt = path.join(config, "plugins", "wt-folder");
      yield* writeSkill(path.join(wt, "skills", "setup"), "name: setup");
      yield* fileSystem.writeFileString(path.join(wt, "plugin.json"), '{"name":"wt"}');
      const off = path.join(config, "plugins", "off");
      yield* writeSkill(path.join(off, "skills", "hidden"), "name: hidden");
      yield* fileSystem.writeFileString(path.join(off, "plugin.json"), '{"name":"off"}');
      yield* fileSystem.writeFileString(
        path.join(config, "config.json"),
        '{"plugins":{"off":{"enabled":false},"wt":{"enabled":true}}}',
      );

      const skills = yield* discoverAgySkills(cwd, { HOME: home });
      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.scope, skill.description]),
        [
          ["global-agent", "user", undefined],
          ["herd-review", "user", "Review a change with subagents."],
          ["release", "project", "Ship it"],
          ["wt:setup", "user", undefined],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("returns nothing when agy has no skill folders", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      assert.deepEqual(yield* discoverAgySkills(home, { HOME: home }), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("rewriteAgySkillMentions", () => {
  const skills = new Set(["herd-review", "wt:pr", "unslop"]);

  it("leaves a prompt without known skills unchanged", () => {
    assert.equal(rewriteAgySkillMentions("costs $5 and $HOME", skills), "costs $5 and $HOME");
  });

  it("puts every mentioned skill at the front once", () => {
    assert.equal(rewriteAgySkillMentions("$wt:pr fix the bug", skills), "/wt:pr fix the bug");
    assert.equal(
      rewriteAgySkillMentions("$unslop then $herd-review and $unslop", skills),
      "/unslop /herd-review then /herd-review and /unslop",
    );
  });

  it("leaves skills in inline handoff history alone", () => {
    const context = "Earlier: $unslop the docs\n\nUser message:\n";
    assert.equal(
      rewriteAgySkillMentions(`${context}fix the bug`, skills, context.length),
      `${context}fix the bug`,
    );
    assert.equal(
      rewriteAgySkillMentions(`${context}/wt:pr fix it with $herd-review`, skills, context.length),
      `/wt:pr /herd-review ${context}fix it with /herd-review`,
    );
  });

  it("puts a known skill command that opens a later line at the front", () => {
    const request = "Round 2 for PR #44.\n\n/wt:pr https://github.com/o/r/pull/44\n\nSteps follow.";
    assert.equal(rewriteAgySkillMentions(request, skills), `/wt:pr ${request}`);
    assert.equal(
      rewriteAgySkillMentions("See:\n```\n/wt:pr url\n```\n/usr/bin/env and /unknown x", skills),
      "See:\n```\n/wt:pr url\n```\n/usr/bin/env and /unknown x",
    );
    const context = "Earlier:\n/unslop the docs\n\nUser message:\n";
    assert.equal(
      rewriteAgySkillMentions(`${context}note first\n/wt:pr url`, skills, context.length),
      `/wt:pr ${context}note first\n/wt:pr url`,
    );
  });

  it("works alongside leading prompt-level slash commands", () => {
    assert.equal(
      rewriteAgySkillMentions("/goal $herd-review fix the bug", skills),
      "/goal /herd-review fix the bug",
    );
    assert.equal(
      rewriteAgySkillMentions("/goal fix the PR using $herd-review", skills),
      "/goal /herd-review fix the PR using /herd-review",
    );
    assert.equal(
      rewriteAgySkillMentions("/compact keep $unslop notes", skills),
      "/compact /unslop keep /unslop notes",
    );
  });
});

describe("parseAgySkillsJson and discoverAgySkillsFromCli", () => {
  it.effect("parses built-in, user, project, plugin, and user-only skills from CLI JSON", () =>
    Effect.gen(function* () {
      const skills = yield* parseAgySkillsJson(
        yield* readFixture("skills.json"),
        "/workspace/project",
      );
      assert.deepEqual(
        skills?.map((skill) => [skill.name, skill.scope, skill.userInvocationOnly]),
        [
          ["antigravity-guide", "system", undefined],
          ["herd-review", "user", undefined],
          ["release", "project", true],
          ["wt:pr", "user", undefined],
        ],
      );

      const nullSkills = yield* parseAgySkillsJson(
        JSON.stringify({ status: "SUCCESS", command: { name: "skills", data: { skills: null } } }),
        "/workspace/project",
      );
      assert.deepEqual(nullSkills, []);

      const dotdotDirSkills = yield* parseAgySkillsJson(
        JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "skills",
            data: {
              skills: [{ name: "dotdot", path: "/workspace/project/..skills/dotdot/SKILL.md" }],
            },
          },
        }),
        "/workspace/project",
      );
      assert.deepEqual(
        dotdotDirSkills?.map((skill) => [skill.name, skill.scope]),
        [["dotdot", "project"]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("classifies project skills inside a symlinked workspace cwd", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const realWorkspace = path.join(root, "real-workspace");
      const linkWorkspace = path.join(root, "link-workspace");
      yield* fileSystem.makeDirectory(realWorkspace, { recursive: true });
      yield* fileSystem.symlink(realWorkspace, linkWorkspace);
      const canonicalWorkspace = yield* fileSystem.realPath(realWorkspace);
      const canonicalSkillPath = path.join(
        canonicalWorkspace,
        ".agents",
        "skills",
        "local",
        "SKILL.md",
      );

      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(999_999_995),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(0),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.succeed(
              encoder.encode(
                JSON.stringify({
                  status: "SUCCESS",
                  command: {
                    name: "skills",
                    data: {
                      skills: [{ name: "local", path: canonicalSkillPath }],
                    },
                  },
                }),
              ),
            ),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );

      const discovered = yield* discoverAgySkillsFromCli({
        binaryPath: "/fake/bin/agy",
        cwd: linkWorkspace,
        environment: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      assert.deepEqual(
        discovered?.map((skill) => [skill.name, skill.scope]),
        [["local", "project"]],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "returns skills from agy -p /skills --output-format json and undefined on failure",
    () =>
      Effect.gen(function* () {
        const fixture = yield* readFixture("skills.json");
        const okSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999_999_997),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(0),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.succeed(encoder.encode(fixture)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        );
        const discovered = yield* discoverAgySkillsFromCli({
          binaryPath: "/fake/bin/agy",
          cwd: "/workspace/project",
          environment: {},
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, okSpawner));
        assert.equal(discovered?.length, 4);

        const failSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999_999_996),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(1),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.succeed(encoder.encode("unknown command\n")),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        );
        const fallback = yield* discoverAgySkillsFromCli({
          binaryPath: "/fake/bin/agy",
          cwd: "/workspace/project",
          environment: {},
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failSpawner));
        assert.isUndefined(fallback);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
