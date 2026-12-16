import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import { type AgentResult, WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import { type WorkflowDefinition } from "./workflow.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";

/** Waits to be let go. */
const hold = `T3.workflow("hold", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(T3.wait("go", { returns: Schema.String }), (said) => Option.getOrElse(said, () => "nobody")),
);
`;
const greet = (says: string) => `const { workflow } = T3;
workflow("greet", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed(${JSON.stringify(says)}),
);
`;

/**
 * A folder holding `hold.ts`, an empty folder of built-in files, and the workflow runtime over
 * them on a fresh database. `engine` stands in for the real one, which needs the clock to run for
 * as long as it is up.
 */
const setup = Effect.fn("setup")(function* (
  wrap: (
    fileSystem: FileSystem.FileSystem,
    folder: { readonly path: string; readonly info: FileSystem.File.Info },
  ) => FileSystem.FileSystem = (fileSystem) => fileSystem,
  engine?: (definitions: ReadonlyArray<WorkflowDefinition>) => Layer.Layer<Workflows.Workflows>,
  agents?: WorkflowAgents["Service"],
  store?: typeof WorkflowStore.layer,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflow-defs-" });
  const directory = path.join(home, "workflows");
  const at = (name: string) => path.join(directory, name);
  const builtIns = path.join(home, "built-in");
  const shipped = (name: string) => path.join(builtIns, name);
  yield* fileSystem.makeDirectory(directory);
  yield* fileSystem.makeDirectory(builtIns);
  yield* fileSystem.writeFileString(at("hold.ts"), hold);
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
    ),
    database,
  );
  const folder = { path: directory, info: yield* fileSystem.stat(directory) };
  const made = WorkflowRuntime.make(
    Effect.succeed(
      (definitions: ReadonlyArray<WorkflowDefinition>) =>
        engine?.(definitions) ??
        WorkflowEngine.layer(definitions, store).pipe(
          Layer.provide(
            agents === undefined
              ? Layer.mock(WorkflowAgents)({})
              : Layer.succeed(WorkflowAgents, agents),
          ),
          Layer.provide(database),
          Layer.provide(NodeCrypto.layer),
        ),
    ),
    directory,
    Effect.succeed(true),
    builtIns,
  ).pipe(Effect.provideService(FileSystem.FileSystem, wrap(fileSystem, folder)));
  return { fileSystem, at, shipped, directory, made, runtime: Layer.effectContext(made) };
});

it.effect(
  "every file in the folder defines workflows, and a saved file is verified before it runs",
  () =>
    Effect.gen(function* () {
      const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const { fileSystem, at, runtime } = yield* setup((fileSystem) => ({
        ...fileSystem,
        watch: () => Stream.fromQueue(changed),
      }));
      const writeOutside = (name: string, contents: string) =>
        fileSystem
          .writeFileString(at(name), contents)
          .pipe(Effect.andThen(Queue.offer(changed, { _tag: "Update", path: at(name) })));

      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
        yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");

        // A file that does not parse is not written, and says where it breaks.
        const broken = yield* definitions.save("greet.ts", "T3.workflow(\n  'x',\n];\n");
        assert.isFalse(broken.changed);
        assert.deepStrictEqual(
          broken.problems.map((problem) => [problem.file, problem.line]),
          [["greet.ts", 3]],
        );
        // Nor is one that defines what another file already does, or drops what a run needs.
        const twice = yield* definitions.save("again.ts", hold);
        assert.include(
          twice.problems[0]?.message ?? "",
          "hold@1 is defined twice, in again.ts and hold.ts",
        );
        const dropped = yield* definitions.save("hold.ts", greet("hello"));
        assert.include(
          dropped.problems[0]?.message ?? "",
          "hold@1 is no longer defined, and 1 of its runs",
        );
        // Nor one that exports something shaped like a workflow without what the engine walks.
        const shaped = yield* definitions.save(
          "shaped.ts",
          'export default [{ name: "shaped", version: 1, body: () => Effect.void }];\n',
        );
        assert.include(shaped.problems[0]?.message ?? "", "is not a workflow");
        // Nor one with an option nothing reads, or a time a schedule cannot fire at.
        const misspelt = yield* definitions.save(
          "misspelt.ts",
          'T3.workflow("misspelt", { version: 1, payload: Schema.Struct({}), retries: 2 }, () => Effect.void);\n',
        );
        assert.include(misspelt.problems[0]?.message ?? "", "does not take `retries`");
        const late = yield* definitions.save(
          "late.ts",
          'T3.workflow("late", { version: 1, payload: T3.Tick, triggers: [T3.daily("9am")] }, () => Effect.void);\n',
        );
        assert.include(late.problems[0]?.message ?? "", "24-hour time");
        const banana = yield* definitions.save(
          "banana.ts",
          'T3.workflow("banana", { version: 1, payload: T3.Tick, triggers: [T3.every("banana")] }, () => Effect.void);\n',
        );
        assert.include(banana.problems[0]?.message ?? "", 'Write one such as "5 minutes"');
        const twoHooks = yield* definitions.save(
          "hooks.ts",
          'T3.workflow("hooks", { version: 1, payload: T3.WebhookRequest, triggers: [T3.webhook("in"), T3.webhook("in")] }, () => Effect.void);\n',
        );
        assert.include(twoHooks.problems[0]?.message ?? "", 'two hooks named "in"');
        assert.include((yield* definitions.remove("hold.ts")).problems[0]?.message ?? "", "hold@1");
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.name),
          ["hold.ts"],
        );
        // The same change made outside the app is refused as a whole: the file still reads as the
        // version that runs, until it is put back.
        const told = (wanted: boolean) =>
          Workflows.wholeLists(workflows.watch).pipe(
            Stream.filter((snapshot) => (snapshot.definition?.problem != null) === wanted),
            Stream.runHead,
          );
        yield* writeOutside("hold.ts", greet("hello"));
        yield* told(true);
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.workflows),
          [["hold@1"]],
        );
        // Only that file is held back: another file's change still runs, and the held one says why.
        const other =
          'T3.workflow("other", { version: 1, payload: Schema.Struct({}) }, () => Effect.void);\n';
        // A file the folder's naming leaves out says so, instead of never running without a word.
        yield* fileSystem.writeFileString(at("my flow.ts"), other);
        assert.deepStrictEqual(yield* definitions.save("other.ts", other), {
          changed: true,
          problems: [],
        });
        yield* workflows.start("other", {}, { idempotencyKey: "o" });
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => [file.name, file.problems.length]),
          [
            ["hold.ts", 1],
            ["other.ts", 0],
          ],
        );
        assert.deepStrictEqual(
          (yield* definitions.read).problems.map((problem) => problem.file),
          ["my flow.ts"],
        );
        yield* fileSystem.remove(at("my flow.ts"));
        assert.deepStrictEqual(yield* definitions.remove("other.ts"), {
          changed: true,
          problems: [],
        });
        yield* writeOutside("hold.ts", hold);
        yield* told(false);
        // A change outside the app that defines a version twice in one file is held back too.
        yield* writeOutside("hold.ts", hold + hold);
        yield* told(true);
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.workflows),
          [["hold@1"]],
        );
        yield* writeOutside("hold.ts", hold);
        yield* told(false);

        // A new file that passes is there from now on, and what it defines can be started.
        const saved = { changed: true, problems: [] };
        assert.deepStrictEqual(yield* definitions.save("greet.ts", greet("hello")), saved);
        assert.equal(yield* fileSystem.readFileString(at("greet.ts")), greet("hello"));
        const greeted = yield* workflows.start("greet", {}, { idempotencyKey: "g" });
        const done = yield* workflows.waitFor(greeted.runId, (run) => run.status === "completed");
        assert.equal(done.result, "hello");
        // The run that was waiting came through the reload and can still be let go.
        yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
        const freed = yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
        assert.equal(freed.result, "go on");

        // Someone breaks a file outside the app: its last good version keeps running, and the
        // other files go on changing.
        const problem = (wanted: boolean) =>
          Workflows.wholeLists(workflows.watch).pipe(
            Stream.filter((snapshot) => (snapshot.definition?.problem != null) === wanted),
            Stream.runHead,
          );
        yield* writeOutside("greet.ts", "T3.workflow(");
        yield* problem(true);
        const read = yield* definitions.read;
        assert.deepStrictEqual(
          read.files.map((file) => [file.name, file.problems.length]),
          [
            ["greet.ts", 1],
            ["hold.ts", 0],
          ],
        );
        const still = yield* workflows.start("greet", {}, { idempotencyKey: "g2" });
        assert.equal(
          (yield* workflows.waitFor(still.runId, (run) => run.status === "completed")).result,
          "hello",
        );
        // And fixes it, saying something else, this time as the file's one default export.
        yield* writeOutside(
          "greet.ts",
          greet("hi").replace("\nworkflow(", "\nexport default workflow("),
        );
        yield* problem(false);
        const fixed = yield* workflows.start("greet", {}, { idempotencyKey: "g3" });
        assert.equal(
          (yield* workflows.waitFor(fixed.runId, (run) => run.status === "completed")).result,
          "hi",
        );
        // A file taken away takes its workflows with it.
        assert.deepStrictEqual(yield* definitions.remove("greet.ts"), saved);
        const gone = yield* workflows
          .start("greet", {}, { idempotencyKey: "g4" })
          .pipe(Effect.flip);
        assert.equal(gone._tag, "WorkflowNotRegisteredError");
        // With no file left, nothing runs, and the runs that ended can still be read.
        assert.deepStrictEqual(yield* definitions.remove("hold.ts"), saved);
        assert.equal((yield* workflows.get(held.runId)).run.status, "completed");
        assert.includeMembers(
          (yield* workflows.list()).map((run) => run.runId),
          [held.runId, greeted.runId],
        );
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** A built-in file: `ship` says who wrote it, and `docked` waits to be let go. */
const builtIn = `T3.workflow("ship", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed("built in"),
);
T3.workflow("docked", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(T3.wait("go", { returns: Schema.String }), (said) => Option.getOrElse(said, () => "nobody")),
);
`;
const mine = (name: string, version: number) =>
  `T3.workflow(${JSON.stringify(name)}, { version: ${version}, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed("mine"),
);
`;

it.effect(
  "built-in files load read-only beside the folder, and a file in the folder overrides one by name",
  () =>
    Effect.gen(function* () {
      const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const { fileSystem, at, shipped, runtime } = yield* setup((fileSystem) => ({
        ...fileSystem,
        watch: () => Stream.fromQueue(changed),
      }));
      yield* fileSystem.writeFileString(shipped("fleet.ts"), builtIn);
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const summaries = (wanted: (names: ReadonlyArray<string>) => boolean) =>
          Workflows.wholeLists(workflows.watch).pipe(
            Stream.map((snapshot) =>
              snapshot.workflows
                .map((workflow) => `${workflow.name}${workflow.builtIn ? " (built in)" : ""}`)
                .toSorted(),
            ),
            Stream.filter(wanted),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        const result = Effect.fn(function* (name: string, key: string) {
          const run = yield* workflows.start(name, {}, { idempotencyKey: key });
          return (yield* workflows.waitFor(run.runId, (run) => run.status === "completed")).result;
        });
        const files = Effect.map(definitions.read, (read) =>
          read.files.map(({ name, workflows, builtIn, overridden }) => ({
            name,
            workflows,
            builtIn,
            overridden,
          })),
        );
        const fleet = Effect.map(files, (all) => {
          const found = all.find((file) => file.name === "built-in/fleet.ts");
          assert.isDefined(found);
          return found;
        });

        assert.deepStrictEqual(yield* summaries(() => true), [
          "docked (built in)",
          "hold",
          "ship (built in)",
        ]);
        assert.deepStrictEqual(yield* files, [
          { name: "hold.ts", workflows: ["hold@1"], builtIn: undefined, overridden: undefined },
          {
            name: "built-in/fleet.ts",
            workflows: ["ship@1", "docked@1"],
            builtIn: true,
            overridden: undefined,
          },
        ]);
        assert.equal(yield* result("ship", "s1"), "built in");

        // It cannot be changed or deleted in place.
        for (const refused of [
          yield* definitions.save("built-in/fleet.ts", mine("ship", 1)),
          yield* definitions.remove("built-in/fleet.ts"),
        ]) {
          assert.isFalse(refused.changed);
          assert.include(refused.problems[0]?.message ?? "", "comes with T3 Code");
        }
        assert.equal(yield* fileSystem.readFileString(shipped("fleet.ts")), builtIn);

        // A file in the folder with the same workflow name runs in its place, with no clash.
        assert.deepStrictEqual(yield* definitions.save("ship.ts", mine("ship", 1)), {
          changed: true,
          problems: [],
        });
        assert.equal(yield* result("ship", "s2"), "mine");
        assert.deepStrictEqual(yield* summaries((names) => names.includes("ship")), [
          "docked (built in)",
          "hold",
          "ship",
        ]);
        assert.deepStrictEqual((yield* fleet).overridden, [{ workflow: "ship", file: "ship.ts" }]);

        // Overriding a version a run still needs is held back, as dropping it from a file is.
        const docked = yield* workflows.start("docked", {}, { idempotencyKey: "d" });
        yield* workflows.waitFor(docked.runId, (run) => run.status === "waiting");
        const early = yield* definitions.save("docked.ts", mine("docked", 2));
        assert.isFalse(early.changed);
        assert.include(early.problems[0]?.message ?? "", "docked@1 is no longer defined");
        yield* fileSystem.writeFileString(at("docked.ts"), mine("docked", 2));
        yield* Queue.offer(changed, { _tag: "Update", path: at("docked.ts") });
        const held = yield* Workflows.wholeLists(workflows.watch).pipe(
          Stream.filter((snapshot) => snapshot.definition?.problem != null),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.include(held.definition?.problem ?? "", "docked@1 is no longer defined");
        assert.include(held.workflows.find((workflow) => workflow.name === "docked") ?? {}, {
          builtIn: true,
        });
        // Once the run ends, the override goes in with no further edit.
        yield* workflows.signal({ runId: docked.runId, wait: "go" }, "go on", { id: "g" });
        yield* workflows.waitFor(docked.runId, (run) => run.status === "completed");
        assert.deepStrictEqual(yield* summaries((names) => names.includes("docked")), [
          "docked",
          "hold",
          "ship",
        ]);
        assert.equal(yield* result("docked", "d2"), "mine");

        // Taking the folder's file away brings the built-in one back.
        assert.deepStrictEqual(yield* definitions.remove("ship.ts"), {
          changed: true,
          problems: [],
        });
        assert.equal(yield* result("ship", "s3"), "built in");
        assert.deepStrictEqual(yield* summaries((names) => names.includes("ship (built in)")), [
          "docked",
          "hold",
          "ship (built in)",
        ]);
        assert.deepStrictEqual((yield* fleet).overridden, [
          { workflow: "docked", file: "docked.ts" },
        ]);
        // So does a file in the folder that stops defining that workflow.
        assert.deepStrictEqual(yield* definitions.save("docked.ts", mine("moored", 1)), {
          changed: true,
          problems: [],
        });
        assert.deepStrictEqual(yield* summaries((names) => names.includes("docked (built in)")), [
          "docked (built in)",
          "hold",
          "moored",
          "ship (built in)",
        ]);
        assert.isUndefined((yield* fleet).overridden);
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/**
 * The runtime over `where` with built-in files from `builtIns`, behind an engine that only notes
 * what each boot was given.
 */
const booting = Effect.fn("booting")(function* (
  where: string,
  builtIns: string,
  gate?: Parameters<typeof WorkflowRuntime.make>[4],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const boots: Array<ReadonlyArray<string>> = [];
  const booted = yield* Queue.unbounded<ReadonlyArray<string>>();
  const context = yield* WorkflowRuntime.make(
    Effect.succeed((definitions: ReadonlyArray<WorkflowDefinition>) => {
      const tags = definitions.map((definition) => `${definition.name}@${definition.version}`);
      boots[boots.length] = tags;
      Queue.offerUnsafe(booted, tags);
      return Workflows.layerDisabled;
    }),
    where,
    Effect.succeed(false),
    builtIns,
    gate,
  ).pipe(
    Effect.provideService(FileSystem.FileSystem, { ...fileSystem, watch: () => Stream.never }),
  );
  return { boots, booted, definitions: Context.get(context, WorkflowRuntime.WorkflowDefinitions) };
});

it.effect("built-ins load only while their gate is on, and the switch needs no restart", () =>
  Effect.gen(function* () {
    const { fileSystem, shipped, directory } = yield* setup();
    yield* fileSystem.writeFileString(shipped("fleet.ts"), mine("fleet", 1));
    let on = false;
    const flipped = yield* Queue.unbounded<boolean>();
    const { booted, definitions } = yield* booting(directory, shipped(""), {
      enabled: Effect.sync(() => on),
      changes: Stream.fromQueue(flipped),
    });
    const names = Effect.map(definitions.read, (read) => read.files.map((file) => file.name));
    const flip = (next: boolean) =>
      Effect.gen(function* () {
        on = next;
        yield* Queue.offer(flipped, next);
        return yield* Effect.raceFirst(
          Queue.take(booted),
          Effect.forever(TestClock.adjust("1 second")),
        );
      });

    assert.deepStrictEqual(yield* Queue.take(booted), ["hold@1"]);
    assert.deepStrictEqual(yield* names, ["hold.ts"]);

    assert.deepStrictEqual(yield* flip(true), ["fleet@1", "hold@1"]);
    assert.deepStrictEqual(yield* names, ["hold.ts", "built-in/fleet.ts"]);

    assert.deepStrictEqual(yield* flip(false), ["hold@1"]);
    assert.deepStrictEqual(yield* names, ["hold.ts"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "a server pointed at one file, or at a built-in folder that is not there, loads no built-ins",
  () =>
    Effect.gen(function* () {
      const { fileSystem, at, shipped, directory } = yield* setup();
      yield* fileSystem.writeFileString(shipped("fleet.ts"), builtIn);

      const alone = yield* booting(at("hold.ts"), shipped(""));
      assert.deepStrictEqual(
        (yield* alone.definitions.read).files.map((file) => file.name),
        ["hold.ts"],
      );
      assert.deepStrictEqual(alone.boots.at(-1), ["hold@1"]);
      assert.include(
        (yield* alone.definitions.remove("built-in/fleet.ts")).problems[0]?.message ?? "",
        "alone",
      );

      const missing = yield* booting(directory, shipped("nowhere"));
      const read = yield* missing.definitions.read;
      assert.deepStrictEqual(
        read.files.map((file) => file.name),
        ["hold.ts"],
      );
      assert.deepStrictEqual(read.problems, []);
      assert.deepStrictEqual(missing.boots.at(-1), ["hold@1"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "built-in files that define a workflow twice clash even while the folder overrides it",
  () =>
    Effect.gen(function* () {
      const { fileSystem, at, shipped, directory } = yield* setup();
      yield* fileSystem.writeFileString(shipped("a.ts"), mine("twin", 1));
      yield* fileSystem.writeFileString(shipped("b.ts"), mine("twin", 1));
      yield* fileSystem.writeFileString(at("twin.ts"), mine("twin", 1));

      const { boots, definitions } = yield* booting(directory, shipped(""));
      const problems = (yield* definitions.read).files.map((file) => [
        file.name,
        file.problems.map((problem) => problem.message),
      ]);
      assert.deepStrictEqual(problems.slice(0, 3), [
        ["hold.ts", []],
        ["twin.ts", []],
        ["built-in/a.ts", []],
      ]);
      assert.include(String(problems[3]?.[1]), "twin@1 is defined twice");
      // Taking the override away runs the first built-in file only, never both.
      assert.deepStrictEqual(yield* definitions.remove("twin.ts"), { changed: true, problems: [] });
      assert.deepStrictEqual(boots.at(-1), ["twin@1", "hold@1"]);
      for (const booted of boots) assert.equal(new Set(booted).size, booted.length);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Vitest's module runner loads a file its own way; only Node keeps a CommonJS file by its path.
it.live("a file without imports or exports loads again after it changes", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* setup();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(at("greet.ts"), greet("hi"));
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const program = Effect.gen(function* () {
        const first = yield* loadDefinitions(file, 1);
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace('"hi"', '"hello"'));
        const second = yield* loadDefinitions(file, 2);
        return [first.length, second.length];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        ["--input-type=module", "--eval", twice, at("greet.ts")],
        { cwd: import.meta.dirname },
      ),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(stdout.trim(), "[1,1]", stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Node keeps an imported module by its address, so a helper the file imports must load again too.
it.live("a file loads again with the current version of the helpers it imports", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* setup();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(at("_helpers.ts"), 'export const x = "old";\n');
    yield* fileSystem.writeFileString(
      at("demo.ts"),
      'import { x } from "./_helpers.ts";\nT3.workflow("demo", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(x));\n',
    );
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const helpers = NodePath.join(NodePath.dirname(file), "_helpers.ts");
      const program = Effect.gen(function* () {
        const first = yield* loadDefinitions(file, 1);
        NodeFS.writeFileSync(helpers, 'export const x = "new";\\nexport const y = "added";\\n');
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace("{ x }", "{ x, y }").replace("version: 1", "version: 2"));
        const second = yield* loadDefinitions(file, 2).pipe(
          Effect.map((loaded) => loaded.map((definition) => definition.version)),
          Effect.catchCause((cause) => Effect.succeed(String(cause))),
        );
        return [first.map((definition) => definition.version), second];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, at("demo.ts")], {
        cwd: import.meta.dirname,
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(stdout.trim(), "[[1],[2]]", stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a change held back by a run goes in once that run ends, with no further edit", () =>
  Effect.gen(function* () {
    // The folder's changes are told by hand, so the test does not hang on a watcher starting.
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const { fileSystem, at, runtime } = yield* setup((fileSystem) => ({
      ...fileSystem,
      watch: () => Stream.fromQueue(changed),
    }));
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
      const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");
      const problem = (wanted: boolean) =>
        Workflows.wholeLists(workflows.watch).pipe(
          Stream.filter((snapshot) => (snapshot.definition?.problem != null) === wanted),
          Stream.runHead,
        );
      yield* fileSystem.writeFileString(at("hold.ts"), greet("hello"));
      yield* Queue.offer(changed, { _tag: "Update", path: at("hold.ts") });
      yield* problem(true);
      yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
      // Nothing is told of the folder now: the held change goes in on its own.
      yield* problem(false);
      assert.deepStrictEqual(
        (yield* definitions.read).files.map((file) => file.workflows),
        [["greet@1"]],
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A rescan loads a file again only when it or a helper it imports changed, so a load that fails
// on a missing helper must count that helper as imported for its creation to be seen.
it.live("a load that cannot find a helper counts it among the files it imports", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* setup();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(
      at("demo.ts"),
      'import { value } from "./helpers/value.ts";\nT3.workflow("demo", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(value));\n',
    );
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const helpers = NodePath.join(NodePath.dirname(file), "helpers");
      const program = Effect.gen(function* () {
        const missing = new Set();
        const failed = yield* loadDefinitions(file, 1, missing).pipe(Effect.flip);
        NodeFS.mkdirSync(helpers);
        NodeFS.writeFileSync(NodePath.join(helpers, "value.ts"), 'export const value = "ready";\\n');
        const found = new Set();
        const loaded = yield* loadDefinitions(file, 2, found);
        return [
          failed._tag,
          [...missing].map((path) => NodePath.relative(NodePath.dirname(file), path)),
          [...found].map((path) => NodePath.relative(NodePath.dirname(file), path)),
          loaded.length,
        ];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, at("demo.ts")], {
        cwd: import.meta.dirname,
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(
      stdout.trim(),
      JSON.stringify([
        "WorkflowDefinitionsLoadError",
        ["helpers/value.ts"],
        ["helpers/value.ts"],
        1,
      ]),
      stderr,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("with no engine up, a change still keeps a version a waiting run needs", () =>
  Effect.gen(function* () {
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    let failing = false;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.suspend(() =>
        failing ? Effect.die(new Error("database temporarily unavailable")) : WorkflowStore.make,
      ),
    );
    const { fileSystem, at, runtime } = yield* setup(
      (fileSystem) => ({ ...fileSystem, watch: () => Stream.fromQueue(changed) }),
      undefined,
      undefined,
      store,
    );
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const problem = (matches: (problem: string | null | undefined) => boolean) =>
        Workflows.wholeLists(workflows.watch).pipe(
          Stream.filter((snapshot) => matches(snapshot.definition?.problem)),
          Stream.runHead,
        );
      const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");
      // The replacement and the restore both fail, so no engine is left to ask about runs.
      failing = true;
      yield* fileSystem.writeFileString(at("greet.ts"), greet("hello"));
      yield* Queue.offer(changed, { _tag: "Create", path: at("greet.ts") });
      yield* problem((text) => text?.includes("engine did not start") === true);
      yield* fileSystem.writeFileString(at("hold.ts"), greet("bye").replace('"greet"', '"bye"'));
      yield* Queue.offer(changed, { _tag: "Update", path: at("hold.ts") });
      failing = false;
      yield* problem((text) => text?.includes("hold@1 is no longer defined") === true);
      yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
      assert.equal(
        (yield* workflows.waitFor(held.runId, (run) => run.status === "completed")).result,
        "go on",
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a reload does not wait for an agent that is still at work, and its step ends with the turn",
  () =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<AgentResult>();
      const started = yield* Deferred.make<void>();
      const { fileSystem, at, runtime } = yield* setup(undefined, undefined, {
        start: (input) =>
          Effect.as(Deferred.succeed(started, undefined), {
            threadId: "thread",
            turnId: input.key,
          }),
        result: () => Deferred.await(ended),
        interrupt: () => Effect.succeed("stopped" as const),
      });
      yield* fileSystem.writeFileString(
        at("helper.ts"),
        `T3.workflow("helper", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(T3.agent("work", { brief: "Do it.", project: "p" }), (done) => done.value),
);
`,
      );
      const ticking = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.raceFirst(effect, Effect.forever(TestClock.adjust("1 second")));
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const helped = yield* ticking(
          Effect.gen(function* () {
            const run = yield* workflows.start("helper", {}, { idempotencyKey: "a" });
            yield* Deferred.await(started);
            yield* workflows.waitFor(run.runId, (row) => row.status === "waiting");
            return run;
          }),
        );

        // The test clock stands still during the save, so an engine that waited for the agent's
        // step to finish would never stop: the step is not given up on, and the turn does not end.
        // The swap cannot be interrupted, so a stuck save is unblocked by ending the turn.
        const saving = yield* Effect.forkChild(definitions.save("greet.ts", greet("hello")));
        const saved = yield* Fiber.await(saving).pipe(
          Effect.timeoutOption("10 seconds"),
          TestClock.withLive,
        );
        if (Option.isNone(saved)) {
          yield* Deferred.succeed(ended, { ending: "completed", detail: "", reply: "late" });
          yield* ticking(Fiber.await(saving));
          assert.fail("The reload waited for the agent's turn to end.");
        }
        assert.isTrue(Exit.isSuccess(saved.value) && saved.value.value.changed);
        assert.equal((yield* workflows.get(helped.runId)).run.status, "waiting");

        // The turn ends after the reload, and the new engine carries its result into the run.
        yield* Deferred.succeed(ended, { ending: "completed", detail: "", reply: "all done" });
        const done = yield* ticking(
          workflows.waitFor(helped.runId, (run) => run.status === "completed"),
        );
        assert.equal(done.result, "all done");
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancellation stops linked launches and corrections acknowledged late", () =>
  Effect.gen(function* () {
    for (const late of ["work/0", "work/0/correct/0"]) {
      const started = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const recorded = yield* Deferred.make<void>();
      const stops: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            stepThread: (...args) =>
              real
                .stepThread(...args)
                .pipe(
                  Effect.tap(() =>
                    args[4].endsWith(`/${late}`)
                      ? Deferred.succeed(recorded, undefined)
                      : Effect.void,
                  ),
                ),
          }),
        ),
      );
      const { fileSystem, at, runtime } = yield* setup(
        undefined,
        undefined,
        {
          start: (input) =>
            (input.key.endsWith(`/${late}`)
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply)))
              : Effect.void
            ).pipe(Effect.as({ threadId: "thread", environment: "env-b", turnId: input.key })),
          result: () => Effect.succeed({ ending: "completed", detail: "", reply: "" }),
          interrupt: (turn) =>
            Effect.sync(() => {
              if (!turn.turnId?.endsWith(`/${late}`)) return "ended" as const;
              stops.push(turn);
              return "stopped" as const;
            }),
        },
        store,
      );
      yield* fileSystem.writeFileString(
        at("helper.ts"),
        `T3.workflow("helper", { version: 1, payload: Schema.Struct({}) }, () =>
  Effect.asVoid(T3.agent("work", { brief: "Do it.", project: "p", environment: "env-b", returns: Schema.Struct({ head: Schema.String }) })),
);
`,
      );
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("helper", {}, { idempotencyKey: late });
        yield* Deferred.await(started);
        yield* workflows.cancel(runId);
        yield* Deferred.succeed(reply, undefined);
        yield* Deferred.await(recorded);
        yield* workflows.sweep;
        assert.deepStrictEqual(stops, [
          { threadId: "thread", environment: "env-b", turnId: `${runId}/${late}` },
        ]);
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "workflows are off until turned on, and a run left waiting when they are turned off goes on once they are on again",
  () =>
    Effect.gen(function* () {
      const { fileSystem, at, shipped, directory, made } = yield* setup();
      // Its top level counts the times it was loaded, as a file in the folder and a built-in one.
      const counted =
        "globalThis.t3GatedLoads = (globalThis.t3GatedLoads ?? 0) + 1;\nexport default [];\n";
      yield* fileSystem.writeFileString(at("counted.ts"), counted);
      yield* fileSystem.writeFileString(shipped("counted.ts"), counted);
      const loads = () => (globalThis as { t3GatedLoads?: number }).t3GatedLoads ?? 0;
      yield* Effect.gen(function* () {
        const { turn, context } = yield* WorkflowRuntime.gate(made, directory);
        const workflows = Context.get(context, Workflows.Workflows);
        const definitions = Context.get(context, WorkflowRuntime.WorkflowDefinitions);
        const start = workflows.start("hold", {}, { idempotencyKey: "h" });

        assert.equal((yield* Effect.flip(start)).message, Workflows.OFF);
        assert.equal((yield* Effect.flip(workflows.list())).message, Workflows.OFF);
        assert.deepStrictEqual((yield* definitions.read).files, []);
        assert.equal(loads(), 0);

        yield* turn(true);
        assert.equal(loads(), 2);
        const held = yield* start;
        yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");

        yield* turn(false);
        const signal = workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
        assert.equal((yield* Effect.flip(signal)).message, Workflows.OFF);

        yield* turn(true);
        yield* signal;
        const freed = yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
        assert.equal(freed.result, "go on");
      }).pipe(Effect.scoped, Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
