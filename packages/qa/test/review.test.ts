import assert from "node:assert/strict";
import { test } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Array, Effect, FileSystem, Option, Order, Path, pipe, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Changes from "../src/changes.ts";
import * as Check from "../src/check.ts";
import * as Format from "../src/format.ts";
import * as Process from "../src/process.ts";
import * as QA from "../src/review.ts";
import * as Rust from "../src/rust.ts";

const check = <E>(
  name: string,
  program: Effect.Effect<void, E, NodeServices.NodeServices | Scope.Scope>,
) => {
  void test(name, () =>
    Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer))),
  );
};

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Process.readOutput(
    ChildProcess.make("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd }),
  );

const commitBaseline = Effect.fnUntraced(function* (root: string) {
  yield* git(root, "add", ".");
  yield* git(
    root,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-qm",
    "baseline",
  );
});

const cliUrl = new URL("../cli.ts", import.meta.url);

const runCli = Effect.fnUntraced(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const path = yield* Path.Path;
  const cli = yield* path.fromFileUrl(cliUrl);

  return yield* Process.capture(ChildProcess.make(process.execPath, [cli, ...args], { cwd }));
});

const checkout = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "qa-test-" });
  const { join } = yield* Path.Path;
  const write = (file: string, text: string) => fs.writeFileString(join(root, file), text);

  yield* git(root, "init", "-q", "--template=");
  yield* fs.makeDirectory(join(root, "src"));
  yield* write(".gitignore", "/target/\n");

  return { root, write, fs, join };
});

const findings = (report: QA.ReviewReport) => {
  const { text, incomplete } = Format.summarize(report);
  assert.equal(incomplete, false, text);

  return Array.flatMap(report.checks, ({ outcome }) =>
    Check.Outcome.guards.Findings(outcome) ? outcome.findings : [],
  );
};

const locations = (report: QA.ReviewReport) =>
  pipe(
    findings(report),
    Array.map(({ file, line, rule }) => `${file}:${line} ${rule}`),
    Array.sort(Order.String),
  );

void test("reporting sorts findings, preserves partial results and strips terminal escapes", () => {
  const later = new Check.Finding({ file: "src/a.ts", line: 10, rule: "a", message: "Later" });
  const earlier = new Check.Finding({ file: "src/a.ts", line: 2, rule: "b", message: "Earlier" });
  const partial = Check.failed("Syntax", "\x1b[31mparse error\x1b[0m", [later, earlier]);
  const passed = Check.completed("Clippy", []);

  assert.deepEqual(
    Format.summarize({ revision: "0123456789abcdef", checks: [passed, partial], repository: [] }),
    {
      count: 2,
      incomplete: true,
      text: `QA · personal checks only · 0123456789
Clippy: Passed
Syntax: Failed · parse error
src/a.ts:2  b
  Earlier
src/a.ts:10  a
  Later
2 advisory findings · incomplete`,
    },
  );
});

check(
  "discovery prefers the nearest checkout, breaking ties in favor of jj",
  Effect.gen(function* () {
    const { root, join, fs } = yield* checkout();
    const nested = join(root, "src");
    yield* fs.makeDirectory(join(root, ".jj"));
    const colocated = yield* Changes.findRoot(nested);
    assert.equal(colocated._tag, "Jujutsu");

    yield* fs.makeDirectory(join(nested, ".git"));
    const inner = yield* Changes.findRoot(nested);
    const expected = yield* fs.realPath(nested);
    assert.equal(inner._tag, "Git");
    assert.equal(inner.root, expected);
  }),
);

check(
  "zero-context hunks handle spaces, a header-like addition and deletion-only ranges",
  Effect.gen(function* () {
    const files = yield* Changes.changedLines(`diff --git a/src/a b.rs b/src/a b.rs
--- a/src/a b.rs
+++ b/src/a b.rs\t
@@ -1 +1 @@
-old
+++ b/not-a-file.rs
@@ -9,2 +8,0 @@
-removed
-removed
@@ -13,0 +12,2 @@
+new
+new
`);

    assert.deepEqual(
      Array.map(files, (change) => change.file),
      ["src/a b.rs"],
    );
    const [change] = files;
    assert.ok(change);
    assert.deepEqual(
      Array.filter([1, 2, 8, 12, 13, 14], (n) => Changes.touches(change, n)),
      [1, 12, 13],
    );
  }),
);

check(
  "real Git diff includes staged, unstaged and new files, but not unchanged lines",
  Effect.gen(function* () {
    const { root, write, join } = yield* checkout();
    const existing = "type Existing = any;\n";
    yield* write("src/with space.ts", existing);
    yield* commitBaseline(root);
    yield* write("src/with space.ts", `${existing}const x = get()!;\n`);
    yield* git(root, "add", ".");
    yield* write("src/with space.ts", `${existing}const x = get()!;\ntype New = any;\n`);
    yield* write("view.tsx", "const view = (p: any) => <span>{p.x}</span>;\n");
    yield* write("module.cts", "type Cjs = any;");
    yield* write("module.mts", "type Esm = any;");
    yield* write("ignore.ts.bak", "type Backup = any;");
    const report = yield* QA.review(join(root, "src"));
    assert.deepEqual(locations(report), [
      "module.cts:1 no-explicit-any",
      "module.mts:1 no-explicit-any",
      "src/with space.ts:2 no-non-null-assertion",
      "src/with space.ts:3 no-explicit-any",
      "view.tsx:1 no-explicit-any",
    ]);
  }),
);

check(
  "TypeScript: distinguish syntax from strings, comments, narrowing and logical negation",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write(
      "ok.mts",
      `// const y: any = x!
const example = "any";
function present(x: unknown) { if (!x) return; return String(x); }`,
    );
    const report = yield* QA.review(root);
    assert.deepEqual(
      Array.map(report.checks, (check) => check.outcome._tag),
      ["Passed"],
    );
  }),
);

check(
  "Effect: report generator throws but not helpers, local catches or lookalikes",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write(
      "effect.ts",
      `import { Effect } from "effect";
const a = Effect.gen(function* () { throw new Error("defect"); });
const b = Effect.fn("test")(function* () { throw new Error("defect"); });
const c = Effect.gen(function* () {
  const helper = () => { throw new Error(); };
  try { throw new Error(); } catch { return yield* Effect.fail("expected"); }
});`,
    );
    yield* write(
      "other.ts",
      `import { Effect } from "other";
const a = Effect.gen(function* () { throw new Error(); });`,
    );
    const report = yield* QA.review(root);
    assert.deepEqual(
      Array.map(findings(report), (finding) => [finding.file, finding.line, finding.rule]),
      [
        ["effect.ts", 2, "throw-in-effect-gen"],
        ["effect.ts", 3, "throw-in-effect-gen"],
      ],
    );
  }),
);

check(
  "Effect: follow nested control flow until a local handler or a different function takes over",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write(
      "flow.tsx",
      `import { Effect } from "effect";
const run = Effect.fnUntraced(function* (ready: boolean) {
  if (!ready) {
    for (;;) { throw new Error("loop"); }
  }
  if (ready) throw new Error("branch");
  try { if (ready) throw new Error("handled"); }
  catch (cause) { throw cause; }
  try { throw new Error("escapes"); } finally { cleanup(); }
  try { runTask(); } catch { recover(); } finally { throw new Error("cleanup"); }
  const callback = () => { if (ready) throw new Error("later"); };
  function helper() { throw new Error("helper"); }
  const obj = { get value() { throw new Error("getter"); } };
  function* other() { throw new Error("plain generator"); }
  try {
    return Effect.gen(function* () { if (ready) throw new Error("inner"); });
  } catch { return yield* Effect.fail("expected"); }
});
const other = Effect.fn("load")(function* () {
  if (ready) return yield* Effect.fail("expected");
  switch (code) { case 1: throw new Error("unexpected"); }
});`,
    );

    const report = yield* QA.review(root);
    assert.deepEqual(
      Array.map(findings(report), ({ line, rule }) => [line, rule]),
      [
        [4, "throw-in-effect-gen"],
        [6, "throw-in-effect-gen"],
        [8, "throw-in-effect-gen"],
        [9, "throw-in-effect-gen"],
        [10, "throw-in-effect-gen"],
        [16, "throw-in-effect-gen"],
        [21, "throw-in-effect-gen"],
      ],
    );
  }),
);

check(
  "Effect: prefer tag predicates and matching except inside broad catch handlers",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write(
      "tags.ts",
      `import { Effect, Match, Predicate } from "effect";
const ready = state._tag === "Ready";
const pending = "Ready" != state['_tag'];
switch (state._tag) { case "Ready": break; }
const valid = Predicate.isTagged(state, "Ready");
const handled = Effect.catch((error) => error._tag === "Missing" ? recover : fail);
const label = state._tag + "!";
const unrelated = state.status === "Ready";
const follow = Effect.catch((error) => {
  const later = () => error._tag !== "Retry";
  return recover;
});`,
    );
    yield* write("plain.ts", 'import { state } from "other"; const ok = state._tag === "Ready";');

    const report = yield* QA.review(root);
    assert.deepEqual(
      Array.map(findings(report), ({ file, line, rule }) => [file, line, rule]),
      [
        ["tags.ts", 2, "no-manual-tag-comparison"],
        ["tags.ts", 3, "no-manual-tag-comparison"],
        ["tags.ts", 4, "no-manual-tag-comparison"],
        ["tags.ts", 10, "no-manual-tag-comparison"],
      ],
    );
  }),
);

check(
  "TypeScript: flag chained assertions once, including a new cast after an unchanged object",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();

    const original = `const props = {
  value: 42,
} as unknown;
const item = load()
  .value;
`;

    yield* write("props.tsx", original);
    yield* commitBaseline(root);
    yield* write(
      "props.tsx",
      original.replace("unknown;", "unknown as Props;").replace(".value;", ".value!;"),
    );
    yield* write(
      "casts.ts",
      `const bad = raw as unknown as User;
const nested = ((raw as Input)) as Output;
const long = raw as First as Second as Third;
const one = raw as User;
const literal = ({ name: "A" } as const) as const;
const checked = { name: raw as string } satisfies User;
const other = { name: raw as string } as User;`,
    );

    const report = yield* QA.review(root);
    assert.deepEqual(locations(report), [
      "casts.ts:1 no-chained-type-assertions",
      "casts.ts:2 no-chained-type-assertions",
      "casts.ts:3 no-chained-type-assertions",
      "props.tsx:3 no-chained-type-assertions",
      "props.tsx:5 no-non-null-assertion",
    ]);
  }),
);

check(
  "Effect: distinguish generic failures and unmapped thunks from typed errors and defects",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write("failures.ts", 'import { Effect } from "effect";\n');
    yield* commitBaseline(root);
    yield* write(
      "failures.ts",
      `import { Effect } from "effect";
const lost = Effect.fail(
  new Error("load failed", { cause })
);
const generic = Effect.fail(Error("invalid"));
const sync = Effect.try(() => parse(input));
const async = Effect.tryPromise(async () => load());
const typed = Effect.fail(new LoadFailed({ cause: new Error("nested") }));
const defect = Effect.die(new Error("invariant"));
const mapped = Effect.tryPromise({ try: () => load(), catch: cause => new LoadFailed({ cause }) });
const config = Effect.try(options);`,
    );
    yield* write(
      "namespace.tsx",
      `import * as Effect from 'effect/Effect';
const failed = Effect.fail(new Error("missing"));
const caught = Effect.try({ try: parse, catch: cause => new ParseError({ cause }) });`,
    );
    yield* write(
      "other.ts",
      `import { Option } from "effect";
import { Effect } from "other";
const unrelated = Effect.fail(new Error());
const unrelatedTry = Effect.try(() => parse());`,
    );

    const report = yield* QA.review(root);
    assert.deepEqual(locations(report), [
      "failures.ts:3 global-error-in-effect-failure",
      "failures.ts:5 global-error-in-effect-failure",
      "failures.ts:6 effect-try-without-catch",
      "failures.ts:7 effect-try-without-catch",
      "namespace.tsx:2 global-error-in-effect-failure",
    ]);
  }),
);

check(
  "Effect: report discarded detached fibers, not scoped forks or retained handles",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write(
      "fibers.ts",
      `import { Effect, Fiber, pipe } from "effect";
Effect.runFork(worker);
const tracked = Effect.runFork(worker);
const go = Effect.gen(function* () {
  yield* Effect.forkDetach(worker);
  yield* worker.pipe(
    Effect.forkDetach, // detached
  );
  yield* pipe(worker, Effect.forkDetach({ startImmediately: true }));
  const owned = yield* Effect.forkDetach(worker);
  yield* Fiber.join(owned);
  yield* worker.pipe(Effect.forkDetach, Effect.flatMap(Fiber.join));
  yield* Effect.forkScoped(worker);
  yield* Effect.forkChild(worker);
  yield* Effect.forkIn(worker, scope);
  return yield* Effect.forkDetach(worker);
});`,
    );

    const report = yield* QA.review(root);
    assert.deepEqual(locations(report), [
      "fibers.ts:2 discarded-fiber",
      "fibers.ts:5 discarded-fiber",
      "fibers.ts:7 discarded-fiber",
      "fibers.ts:9 discarded-fiber",
    ]);
  }),
);

check(
  "Effect: flag visibly unbounded retries but recognize attempts and enclosing timeouts",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write(
      "retry.ts",
      `import { Effect, Schedule } from "effect";
const forever = Effect.retry(work, Schedule.forever);
const backoff = work.pipe(Effect.retry(Schedule.exponential("1 second")));
const filtered = work.pipe(Effect.retry({ schedule: Schedule.spaced("100 millis"), while: transient }));
const perAttempt = work.pipe(Effect.timeout("2 seconds"), Effect.retry(Schedule.forever));
const fallback = Effect.retryOrElse(work, Schedule.fixed("1 second"), recover);
const separate = [
  Effect.retry(work, Schedule.forever),
  Effect.timeout(other, "1 second"),
];
const limited = Effect.retry(work, { schedule: Schedule.forever, times: 3 });
const timed = work.pipe(Effect.retry(Schedule.spaced("50 millis")), Effect.timeout("2 seconds"));
const outer = Effect.timeout(Effect.retry(work, Schedule.forever), "2 seconds");
const chained = work.pipe(Effect.retry(Schedule.forever)).pipe(Effect.timeoutOption("1 minute"));
const counted = Effect.retry(work, Schedule.recurs(3));
const custom = Effect.retry(work, Schedule.spaced("1 second").pipe(Schedule.upTo({ times: 4 })));
const spread = Effect.retry(work, { ...policy, schedule: Schedule.forever });
const external = Effect.retry(work, policy);
const repeat = Effect.repeat(work, Schedule.forever);
const short = Effect.retry(work, { times, schedule: Schedule.spaced("1 second") });
const computed = Effect.retry(work, { [limit]: 2, schedule: Schedule.forever });`,
    );
    yield* write(
      "foreign.ts",
      `import { Effect } from "effect";
import { Schedule } from "other";
const custom = Effect.retry(work, Schedule.forever);`,
    );

    const report = yield* QA.review(root);
    assert.deepEqual(locations(report), [
      "retry.ts:2 no-unbounded-retry",
      "retry.ts:3 no-unbounded-retry",
      "retry.ts:4 no-unbounded-retry",
      "retry.ts:5 no-unbounded-retry",
      "retry.ts:6 no-unbounded-retry",
      "retry.ts:8 no-unbounded-retry",
    ]);
  }),
);

check(
  "Effect rules follow multiline calls and comments but ignore type-only imports",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write(
      "layout.tsx",
      `import { Effect, Schedule } from "effect";
const scoped = Effect.fn(
  "work"
)(function* () {
  throw new Error("oops");
});
const load = Effect /* immediate */ .try(() => parse());
const failed = Effect
  .fail(new Error("bad"));
const retry = Effect .retry(load, Schedule
  .exponential("1 second"));
const limited = load.pipe(Effect.retry(Schedule.forever), Effect
  .timeout("1 second"));
const detached = Effect.gen(function* () {
  yield /* detached */ * Effect.forkDetach(load);
  yield Effect.forkDetach(load);
});
const timed = Effect.fn(
  "timed"
)(function* () {}, Effect.retry(Schedule.forever), Effect.timeout("2 seconds"));`,
    );
    yield* write(
      "types.ts",
      `import /* doc */ type { Effect } from "effect";
const failed = Effect.fail(new Error("unrelated"));`,
    );
    yield* write(
      "imports.ts",
      `import { Effect, type Schedule } from 'effect';
const unrelated = Effect.retry(job, Schedule.forever);`,
    );
    yield* write(
      "namespace.ts",
      `import * as Effect from "effect/Effect";
import * as Schedule from 'effect/Schedule';
const retry = Effect.retry(job, Schedule.forever);`,
    );

    const report = yield* QA.review(root);
    assert.deepEqual(locations(report), [
      "layout.tsx:10 no-unbounded-retry",
      "layout.tsx:15 discarded-fiber",
      "layout.tsx:5 throw-in-effect-gen",
      "layout.tsx:7 effect-try-without-catch",
      "layout.tsx:9 global-error-in-effect-failure",
      "namespace.ts:3 no-unbounded-retry",
    ]);
  }),
);

check(
  "a syntax error is incomplete without losing findings from other files",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write("broken.ts", "function broken( {");
    yield* write("other.ts", "type A = any;");
    const report = yield* QA.review(root);
    const summary = Format.summarize(report);
    assert.equal(summary.incomplete, true);
    assert.match(summary.text, /Incomplete syntax tree: broken.ts:1/);
    assert.equal(summary.count, 1);
  }),
);

check(
  "the standalone CLI reviews a jj working copy and distinguishes findings from incomplete checks",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "qa-jj-" });
    const { join } = yield* Path.Path;
    yield* Process.readOutput(ChildProcess.make("jj", ["git", "init", "."], { cwd: root }));

    yield* fs.writeFileString(join(root, "sample.ts"), "type A = any;\n");
    const first = yield* runCli(root);
    assert.equal(first.code, 1, first.stderr);
    assert.match(first.stdout, /sample.ts:1  no-explicit-any/);
    yield* fs.writeFileString(join(root, "sample.ts"), "type A = unknown;\n");
    const clean = yield* runCli(root, ".");
    assert.equal(clean.code, 0, clean.stderr);
    yield* fs.writeFileString(join(root, "loose.rs"), "fn main() {}\n");
    const last = yield* runCli(root);
    assert.equal(last.code, 2);
    assert.match(last.stdout, /Unavailable.*No Cargo.toml/);
    const help = yield* runCli(root, "--help");
    assert.equal(help.code, 0);
    assert.match(help.stdout, /--allow-build/);
    const invalid = yield* runCli(root, "--unexpected");
    assert.equal(invalid.code, 2);
  }),
);

const cargoProject = Effect.fnUntraced(function* () {
  const fixture = yield* checkout();
  yield* fixture.write(
    "Cargo.toml",
    `[package]
name = "qa_fixture"
version = "0.1.0"
edition = "2021"
`,
  );
  yield* fixture.write("src/lib.rs", "pub fn value() -> u8 { 1 }\n");
  yield* Process.readOutput(
    ChildProcess.make("cargo", ["generate-lockfile", "--offline"], { cwd: fixture.root }),
  );

  return fixture;
});

const rustLocations = (report: QA.ReviewReport) =>
  pipe(
    findings(report),
    Array.sortWith((finding) => finding.line, Order.Number),
    Array.map(({ line, rule }) => [line, rule]),
  );

check(
  "Clippy: detect three personal rules once each and preserve the repository config",
  Effect.gen(function* () {
    const { root, write, fs, join } = yield* cargoProject();
    const original = "allow-unwrap-in-tests = false\nmax-fn-params-bools = 2\n";
    yield* write("clippy.toml", original);
    yield* write(
      "src/lib.rs",
      `pub fn serve(a: bool, b: bool, x: Option<u8>) {
    if a {
        if b {
            if x.is_some() { println!("hi"); }
        }
    }
    println!("{}", x.unwrap());
}
#[test]
fn ok() { assert_eq!("1".parse::<u8>().unwrap(), 1); }
#[allow(clippy::fn_params_excessive_bools, reason = "match the callback signature")]
pub fn callback(_a: bool, _b: bool) {}
`,
    );
    const report = yield* QA.review(root, () => Effect.succeed(true));
    assert.deepEqual(rustLocations(report), [
      [1, "clippy::fn_params_excessive_bools"],
      [3, "clippy::excessive_nesting"],
      [7, "clippy::unwrap_used"],
    ]);
    const { text, count } = Format.summarize(report);
    assert.equal(count, 3);
    assert.match(text, /clippy\.toml declares max-fn-params-bools = 2; personal limit: 1\./);
    assert.doesNotMatch(text, /allow-unwrap-in-tests|Repository.*Passed/);

    const preserved = yield* fs.readFileString(join(root, "clippy.toml"));
    assert.equal(preserved, original);
  }),
);

check(
  "Clippy limits: only annotate differing declarations for the rule that fired",
  Effect.gen(function* () {
    const { root, write } = yield* cargoProject();
    yield* write(
      ".clippy.toml",
      `"too-many-arguments-threshold" = 3
max-fn-params-bools = 1
excessive-nesting-threshold = 0`,
    );
    yield* write(
      "src/lib.rs",
      `pub fn run(a: bool, b: bool, x: u8, y: u8, z: u8) {
    if a {
        if b {
            if x == y { println!("{z}"); }
        }
    }
}`,
    );

    const report = yield* QA.review(root, () => Effect.succeed(true));

    const limits = pipe(
      findings(report),
      Array.sortWith(({ rule }) => rule, Order.String),
      Array.map(({ rule, limit }) => [rule, limit]),
    );

    assert.deepEqual(limits, [
      [
        "clippy::excessive_nesting",
        {
          source: ".clippy.toml",
          setting: "excessive-nesting-threshold",
          declared: 0,
          personal: 2,
        },
      ],
      ["clippy::fn_params_excessive_bools", undefined],
      [
        "clippy::too_many_arguments",
        {
          source: ".clippy.toml",
          setting: "too-many-arguments-threshold",
          declared: 3,
          personal: 4,
        },
      ],
    ]);
  }),
);

check(
  "Clippy limits: preserve advice when declarations are invalid, ambiguous or indirect",
  Effect.gen(function* () {
    const { root, write, fs, join } = yield* cargoProject();
    yield* write("src/lib.rs", "pub fn connect(_read: bool, _write: bool) {}");

    yield* write("clippy.toml", 'max-fn-params-bools = "private-token"');
    const invalid = yield* runCli(root, "--allow-build");
    assert.equal(invalid.code, 2, invalid.stdout);
    assert.match(
      invalid.stdout,
      /limit comparison: Failed · Expected nonnegative integer limits in clippy\.toml/,
    );
    assert.match(invalid.stdout, /1 advisory finding · incomplete/);
    assert.doesNotMatch(invalid.stdout + invalid.stderr, /private-token|personal limit/);

    yield* write("clippy.toml", "max-fn-params-bools = 2");
    yield* write(".clippy.toml", "max-fn-params-bools = 4");

    const summarize = QA.review(root, () => Effect.succeed(true)).pipe(
      Effect.map(Format.summarize),
    );

    const both = yield* summarize;
    assert.match(both.text, /Found both/);

    yield* fs.remove(join(root, "clippy.toml"));
    yield* fs.rename(join(root, ".clippy.toml"), join(root, "other.toml"));
    yield* fs.symlink(join(root, "other.toml"), join(root, "clippy.toml"));

    const indirect = yield* summarize;
    assert.match(indirect.text, /Expected a regular TOML file/);

    for (const report of [both, indirect]) {
      assert.doesNotMatch(report.text, /personal limit/);
      assert.equal(report.count, 1);
      assert.equal(report.incomplete, true);
    }
  }),
);

check(
  "Clippy: point at edited parameters and chained calls, not unchanged signatures or blocks",
  Effect.gen(function* () {
    const { root, write } = yield* cargoProject();

    const original = `pub fn configure(
    _first: bool, // Accept a literal '{'.
    _second: u8,
) {}

pub fn read(value: Option<u8>) -> u8 {
    value
        .unwrap_or_default()
}

pub fn existing(a: bool, b: bool) {
    if a {
        if b {
            if a && b {
                let _flag: bool = true;
            }
        }
    }
}
`;

    yield* write("src/lib.rs", original);
    yield* commitBaseline(root);
    yield* write(
      "src/lib.rs",
      original
        .replace("_second: u8", "_second: bool")
        .replace("unwrap_or_default()", "unwrap()")
        .replace("bool = true", "bool = false"),
    );

    const report = yield* QA.review(root, () => Effect.succeed(true));
    assert.deepEqual(rustLocations(report), [
      [3, "clippy::fn_params_excessive_bools"],
      [8, "clippy::unwrap_used"],
    ]);
  }),
);

check(
  "Clippy: report missing suppression reasons and stale expectations",
  Effect.gen(function* () {
    const { root, write } = yield* cargoProject();
    yield* write(
      "src/lib.rs",
      `#[allow(dead_code)]
fn unjustified() {}
#[expect(dead_code)]
fn implicit() {}
#[expect(dead_code, reason = "internal hook")]
pub fn now_public() {}
#[expect(dead_code, reason = "used only in the full build")]
fn conditional() {}
#[allow(dead_code, reason = "preserve the ABI")]
fn exported() {}
`,
    );

    const report = yield* QA.review(root, () => Effect.succeed(true));
    assert.deepEqual(rustLocations(report), [
      [1, "clippy::allow_attributes_without_reason"],
      [3, "clippy::allow_attributes_without_reason"],
      [5, "unfulfilled_lint_expectations"],
    ]);
  }),
);

check(
  "Clippy: distinguish wide signatures, redundant clones and divergent match arms",
  Effect.gen(function* () {
    const { root, write } = yield* cargoProject();
    yield* write(
      "src/lib.rs",
      `pub fn combine(a: u32, b: u32, c: u32, d: u32, e: u32) -> u32 {
    a + b + c + d + e
}
pub fn four(a: u32, b: u32, c: u32, d: u32) -> u32 {
    a + b + c + d
}
pub fn move_it(text: String) -> String {
    text.clone()
}
pub fn duplicate(text: String) -> (String, String) {
    (text.clone(), text)
}
pub fn convert(input: Option<u32>) -> u32 {
    let value = match input {
        Some(value) => value,
        None => return 1,
    };
    value + 1
}
pub fn fallback(input: Option<u32>) -> u32 {
    match input {
        Some(value) => value,
        None => 1,
    }
}
`,
    );

    const report = yield* QA.review(root, () => Effect.succeed(true));
    assert.deepEqual(rustLocations(report), [
      [1, "clippy::too_many_arguments"],
      [8, "clippy::redundant_clone"],
      [14, "clippy::manual_let_else"],
    ]);
  }),
);

check(
  "Clippy: accept one boolean, shallow nesting, propagation and a test unwrap",
  Effect.gen(function* () {
    const { root, write } = yield* cargoProject();
    yield* write(
      "src/lib.rs",
      `pub fn serve(a: bool, x: Option<u8>) -> Option<u8> {
    if a { return Some(x? + 1); }
    None
}
#[test]
fn ok() { assert_eq!(serve(true, Some(1)).unwrap(), 2); }
`,
    );
    const report = yield* QA.review(root, () => Effect.succeed(true));
    assert.deepEqual(
      Array.map(report.checks, (check) => check.outcome._tag),
      ["Passed"],
      Format.summarize(report).text,
    );
  }),
);

check(
  "denied Cargo builds cannot run a build script or suppress TypeScript findings",
  Effect.gen(function* () {
    const { root, write, fs, join } = yield* cargoProject();
    yield* write("build.rs", 'fn main() { std::fs::write("marker", "ran").unwrap(); }');
    yield* write("x.ts", "const x: any = 1;");
    const report = yield* QA.review(root);
    const executed = yield* fs.exists(join(root, "marker"));
    assert.equal(executed, false);
    assert.equal(Format.summarize(report).incomplete, true);
    assert.equal(Format.summarize(report).count, 1);
    assert.deepEqual(
      Array.map(report.checks, (check) => check.outcome._tag),
      ["Unavailable", "Findings"],
    );
  }),
);

check(
  "the CLI only grants build permission for the invocation carrying --allow-build",
  Effect.gen(function* () {
    const { root } = yield* cargoProject();
    const allowed = yield* runCli(root, "--allow-build", root);
    assert.equal(allowed.code, 0, allowed.stdout);
    assert.match(allowed.stdout, /Clippy.*Passed/);

    const denied = yield* runCli(root, root);
    assert.equal(denied.code, 2, denied.stdout);
    assert.match(denied.stdout, /Unavailable.*Build not approved/);
  }),
);

check(
  "a failed compilation cannot pass",
  Effect.gen(function* () {
    const { root, write } = yield* cargoProject();
    yield* write("src/lib.rs", "pub fn broken() { not_defined(); }");
    const report = yield* QA.review(root, () => Effect.succeed(true));
    assert.match(Format.summarize(report).text, /Failed.*not_defined/);
  }),
);

const inspectCargo = (stdout: string) => {
  const code = ChildProcessSpawner.ExitCode(0);

  return Rust.clippyResult("Clippy", { code, stdout, stderr: "" }, Option.none);
};

check(
  "a zero exit code cannot excuse missing, conflicting, or undecodable Cargo evidence",
  Effect.gen(function* () {
    const empty = yield* inspectCargo("");
    assert.equal(empty.outcome._tag, "Failed");

    const conflict = yield* inspectCargo(`{"reason":"build-finished","success":true}
{"reason":"build-finished","success":false}`);

    assert.equal(conflict.outcome._tag, "Failed");

    const malformed = yield* Effect.flip(inspectCargo('{"reason":"compiler-message"}'));
    assert.equal(malformed._tag, "SchemaError");
  }),
);

check(
  "malformed hunks and oversized tool output fail instead of producing a partial review",
  Effect.gen(function* () {
    const patch = "diff --git a/a.ts b/a.ts\n+++ b/a.ts\n@@ invalid @@\n+type A = any;\n";
    const malformed = yield* Effect.flip(Changes.changedLines(patch));
    assert.match(malformed.message, /Malformed unified diff hunk/);

    const command = ChildProcess.make(process.execPath, [
      "-e",
      "process.stdout.write(Buffer.alloc(16 * 1024 * 1024 + 1))",
    ]);

    const overflow = yield* Effect.flip(Process.capture(command));
    assert.match(overflow.message, /16 MiB/);
  }),
);

check(
  "a mid-review edit to an untracked file invalidates the result",
  Effect.gen(function* () {
    const { root, write } = yield* cargoProject();

    const report = yield* QA.review(root, () =>
      write("src/lib.rs", "// different\n").pipe(Effect.orDie, Effect.as(false)),
    );

    assert.match(Format.summarize(report).text, /diff changed/);
    assert.equal(report.revision, undefined);
  }),
);

check(
  "mise discovery shows declared checks even on a clean checkout without running tasks",
  Effect.gen(function* () {
    const { root, write, fs, join } = yield* checkout();
    yield* write(
      "mise.toml",
      `[env]
test = "not a task"
[tasks]
check = { depends = ["lint", "test"], run = "touch ran" }
"check:offline" = "touch ran"
deploy = "touch ran"
[tasks.lint]
run = """
# [tasks.verify]
touch ran
"""`,
    );
    yield* commitBaseline(root);

    const result = yield* runCli(join(root, "src"), "--allow-build");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Working diff: NotApplicable/);
    assert.match(
      result.stdout,
      /Repository task candidates · not run\n  mise.toml: check, check:offline, lint\n/,
    );
    assert.doesNotMatch(result.stdout, /touch|deploy|verify|\btest\b/);
    const ran = yield* fs.exists(join(root, "ran"));
    assert.equal(ran, false);
  }),
);

check(
  "unreadable task sources leave personal findings intact without leaking configuration",
  Effect.gen(function* () {
    const { root, write, fs, join } = yield* checkout();
    yield* write("feature.ts", "type Value = any;");
    yield* write("mise.toml", '[tasks]\ncheck = "private-token');
    yield* write("src/other.toml", '[tasks]\nverify = "touch ran"');
    yield* fs.symlink(join(root, "src/other.toml"), join(root, ".mise.toml"));

    const result = yield* runCli(root);
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stdout, /feature.ts:1  no-explicit-any/);
    assert.match(result.stdout, /Task discovery \(mise.toml\): Failed · Taplo/);
    assert.match(result.stdout, /Task discovery \(\.mise.toml\): Failed · Expected a regular/);
    assert.doesNotMatch(result.stdout, /private-token|verify|touch ran/);
    assert.match(result.stdout, /1 advisory finding · incomplete/);
  }),
);

check(
  "mise file tasks use executable names, namespaces and defaults without reading script bodies",
  Effect.gen(function* () {
    const { root, write, fs, join } = yield* checkout();
    yield* fs.makeDirectory(join(root, ".mise/tasks/check"), { recursive: true });
    yield* fs.makeDirectory(join(root, "mise-tasks"));

    const scripts = [
      ".mise/tasks/check/_default.sh",
      ".mise/tasks/check/fast",
      "mise-tasks/lint.nu",
      "mise-tasks/verify.txt",
      "mise-tasks/ci.backup.sh",
    ];

    yield* Effect.forEach(scripts, (file) =>
      write(file, "#!/bin/sh\ntouch ran\n").pipe(Effect.andThen(fs.chmod(join(root, file), 0o755))),
    );
    yield* write(".mise/tasks/test", "not executable");
    yield* write("mise.toml", '[tasks]\ntest = "touch ran"');

    const report = yield* QA.review(root);
    assert.deepEqual(report.repository, [
      { source: "mise.toml", names: ["test"] },
      { source: ".mise/tasks", names: ["check", "check:fast"] },
      { source: "mise-tasks", names: ["lint"] },
    ]);
    assert.deepEqual(findings(report), []);
    const ran = yield* fs.exists(join(root, "ran"));
    assert.equal(ran, false);
  }),
);

check(
  "an indirect mise directory cannot supply checks or hide other task sources",
  Effect.gen(function* () {
    const { root, write, fs, join } = yield* checkout();
    yield* write("src/check", "#!/bin/sh\nexit 0\n");
    yield* fs.chmod(join(root, "src/check"), 0o755);
    yield* fs.symlink(join(root, "src"), join(root, "mise-tasks"));
    yield* write(".mise.toml", '[tasks]\nci = "touch ran"');

    const report = yield* QA.review(root);
    assert.deepEqual(report.repository, [{ source: ".mise.toml", names: ["ci"] }]);
    const summary = Format.summarize(report);
    assert.equal(summary.incomplete, true);
    assert.match(summary.text, /Task discovery \(mise-tasks\): Failed · .*indirect/);
  }),
);

check(
  "root recipes are candidates, not instructions to evaluate includes, variables or commands",
  Effect.gen(function* () {
    const { root, write, join, fs } = yield* checkout();
    yield* write("sgconfig.yml", "not: valid: ast-grep configuration");
    yield* write(
      "Makefile",
      `marker := $(shell touch ran)
include never-loaded.mk
.PHONY: verify
test := not-a-target
define example
define inner
verify:
endef
ci:
endef
check test: lint
\ttouch ran
verify$(SUFFIX): lint
lint::
\t@echo test:
`,
    );
    yield* write(
      "justfile",
      `import "never-loaded.just"
verify := \`touch ran\`
example := '''
typecheck:
'''
# test:
@check: lint
    touch ran
lint:
    echo ci:
test required:
    touch ran
`,
    );

    const report = yield* QA.review(root);
    assert.deepEqual(report.repository, [
      { source: "justfile", names: ["check", "lint"] },
      { source: "Makefile", names: ["check", "lint", "test"] },
    ]);
    assert.deepEqual(findings(report), []);
    const ran = yield* fs.exists(join(root, "ran"));
    assert.equal(ran, false);
  }),
);

check(
  "an oversized task file does not suppress other candidates or count as a finding",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write("GNUmakefile", "check:\n#" + "x".repeat(1024 * 1024));
    yield* write(".justfile", "verify:\n    exit 0\n");

    const result = yield* runCli(root);
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stdout, /Task discovery \(GNUmakefile\): Failed · .*1 MiB/);
    assert.match(result.stdout, /Repository task candidates · not run\n  \.justfile: verify\n/);
    assert.match(result.stdout, /0 advisory findings · incomplete/);
  }),
);

check(
  "incomplete recipe trees keep other discoveries without echoing source",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    yield* write("justfile", "check:\n    true\nbad := 'private-token\n");
    yield* write("Makefile", "test: lint\n\ttrue\n");

    const result = yield* runCli(root);
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stdout, /Task discovery \(justfile\): Failed · Incomplete syntax tree/);
    assert.match(result.stdout, /Makefile: test/);
    assert.doesNotMatch(result.stdout, /private-token|justfile: check/);
  }),
);

check(
  "no applicable lines and unavailable checks are distinct",
  Effect.gen(function* () {
    const { root, write } = yield* checkout();
    const empty = yield* QA.review(root);
    assert.equal(empty.checks[0].outcome._tag, "NotApplicable");
    yield* write("loose.rs", "fn main() {}\n");
    const loose = yield* QA.review(root);
    assert.equal(loose.checks[0].outcome._tag, "Unavailable");

    const missing = yield* Effect.flip(
      Process.capture(ChildProcess.make("qa-nonexistent-executable", [], { cwd: root })),
    );

    assert.equal(missing._tag, "CheckUnavailable");
  }),
);
