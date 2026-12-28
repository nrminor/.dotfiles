import {
  Array,
  Effect,
  FileSystem,
  HashMap,
  Match,
  Option,
  Path,
  Record,
  Schema,
  String,
} from "effect";
import { ChildProcess } from "effect/process";
import * as Changes from "./changes.ts";
import * as Check from "./check.ts";
import * as ClippyLimits from "./clippy-limits.ts";
import * as Process from "./process.ts";

type RustChange = typeof Changes.SourceChange.cases.Rust.Type;

const advice = {
  "clippy::allow_attributes_without_reason":
    'Remove the suppression or explain the exception with reason = "...".',
  unfulfilled_lint_expectations:
    "This expectation was not met on a checked target. Remove it or narrow its scope.",
  "clippy::too_many_arguments": "Consider grouping related arguments or splitting the operation.",
  "clippy::redundant_clone": "Move the value instead of cloning it at its last use.",
  "clippy::manual_let_else": "Use let ... else to handle the early exit before the main path.",
  "clippy::unwrap_used": "Propagate the error or explain the invariant with expect().",
  "clippy::fn_params_excessive_bools":
    "Use an enum or separate methods instead of multiple boolean parameters.",
  "clippy::excessive_nesting": "Reduce nesting to two levels. Consider a guard or early return.",
};

const rule = Schema.Literals(Record.keys(advice));

const isPersonalRule = Schema.is(rule);

const Span = Schema.Struct({
  file_name: Schema.String,
  line_start: Schema.Int.check(Schema.isGreaterThan(0)),
  line_end: Schema.Int.check(Schema.isGreaterThan(0)),
  is_primary: Schema.Boolean,
  text: Schema.Array(Schema.Struct({ text: Schema.String })),
});

const Diagnostic = Schema.Struct({
  code: Schema.NullOr(Schema.Struct({ code: Schema.String })),
  level: Schema.String,
  message: Schema.String,
  spans: Schema.Array(Span),
});

const CargoEvent = Schema.Union([
  Schema.Struct({ reason: Schema.Literal("compiler-message"), message: Diagnostic }),
  Schema.Struct({ reason: Schema.Literal("build-finished"), success: Schema.Boolean }),
  Schema.Struct({ reason: Schema.Literal("compiler-artifact") }),
  Schema.Struct({ reason: Schema.Literal("build-script-executed") }),
]).pipe(Schema.toTaggedUnion("reason"));

const decodeEvent = Schema.decodeEffect(Schema.fromJsonString(CargoEvent));

type LocateSource = (filename: string) => Option.Option<RustChange>;

// Clippy spans the whole item for boolean parameters. Approximate the header boundary
// with the first opening brace outside line comments; don't resurface it on body edits.
const lastRelevantLine = (code: typeof rule.Type, span: typeof Span.Type) =>
  Match.value(code).pipe(
    Match.when("clippy::fn_params_excessive_bools", () =>
      Array.findFirstIndex(span.text, ({ text }) => String.split(text, "//")[0].includes("{")).pipe(
        Option.match({
          onSome: (index) => span.line_start + index,
          onNone: () => span.line_end,
        }),
      ),
    ),
    Match.when("clippy::excessive_nesting", () => span.line_start),
    Match.orElse(() => span.line_end),
  );

const findingsFor = (message: typeof Diagnostic.Type, locate: LocateSource) => {
  const code = message.code?.code;

  if (!isPersonalRule(code)) return [];

  return Array.flatMap(message.spans, (span) => {
    if (!span.is_primary) return [];

    return Option.gen(function* () {
      const change = yield* locate(span.file_name);
      const end = lastRelevantLine(code, span);
      const line = yield* Changes.firstEditedLine(change, span.line_start, end);

      return new Check.Finding({ file: change.file, line, rule: code, message: advice[code] });
    }).pipe(Option.toArray);
  });
};

export const clippyResult = Effect.fnUntraced(function* (
  name: string,
  result: Effect.Success<ReturnType<typeof Process.capture>>,
  locate: LocateSource,
) {
  const lines = Array.filter(result.stdout.split("\n"), (line) => line.trim().length > 0);
  const events = yield* Effect.forEach(lines, (line) => decodeEvent(line));
  const messages = Array.filter(events, CargoEvent.guards["compiler-message"]);

  const problem = Array.findFirst(
    messages,
    ({ message }) => message.level === "error" || message.code?.code === "unknown_lints",
  );

  const completions = Array.filter(events, CargoEvent.guards["build-finished"]);
  const finished = completions.length === 1 && completions[0]?.success;

  // Cargo can emit the same diagnostic for both the library and its test target.
  const findings = Array.dedupe(
    Array.flatMap(messages, ({ message }) => findingsFor(message, locate)),
  );

  if (result.code !== 0 || !finished || Option.isSome(problem)) {
    const reason = Option.match(problem, {
      onSome: ({ message }) => message.message,
      onNone: () => result.stderr.trim().slice(-800) || "Cargo did not report a successful build.",
    });

    return Check.failed(name, reason, findings);
  }

  return Check.completed(name, findings);
});

// Pick the outermost manifest for each changed file, so a Cargo workspace runs only once.
const cargoRoot = Effect.fnUntraced(function* (root: string, change: RustChange) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parents = Array.dropRight(change.file.split("/"), 1);
  const candidates = Array.scan(parents, root, (dir, component) => path.join(dir, component));

  const found = yield* Effect.findFirst(candidates, (dir) =>
    fs.exists(path.join(dir, "Cargo.toml")),
  );

  return yield* Option.match(found, {
    onSome: Effect.succeed,
    onNone: () => new Check.Unavailable({ message: `No Cargo.toml for ${change.file}.` }),
  });
});

const policy = new URL("../policy", import.meta.url);

const checkWorkspace = Effect.fn("qa.checkWorkspace")(function* (
  name: string,
  cwd: string,
  locate: LocateSource,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const config = yield* path.fromFileUrl(policy);

  const file = path.join(config, "clippy.toml");

  if (!(yield* fs.exists(file)))
    return [Check.unavailable(name, "Missing personal Clippy policy.")];

  // Separate advisory invocation: never write our thresholds into a project.
  const command = ChildProcess.make(
    "cargo",
    [
      "clippy",
      "--workspace",
      "--all-targets",
      "--frozen",
      "--no-deps",
      "--message-format=json",
      "--",
      ...Array.map(rule.literals, (id) => `-W${id}`),
    ],
    {
      cwd,
      stdin: "ignore",
      forceKillAfter: "2 seconds",
      env: { CLIPPY_CONF_DIR: config },
      extendEnv: true,
    },
  );

  const result = yield* Process.capture(command);

  if (
    result.code !== 0 &&
    /no such command: .clippy|clippy.*is not installed/i.test(result.stderr)
  ) {
    return [Check.unavailable(name, "Cargo Clippy is not installed.")];
  }

  const check = yield* clippyResult(name, result, locate);

  if (!Check.Outcome.guards.Findings(check.outcome)) return [check];

  return yield* ClippyLimits.annotate(cwd, file, check.outcome.findings).pipe(
    Effect.match({
      onSuccess: (items) => [Check.completed(name, items)],
      onFailure: (error) => [check, Check.incomplete(`${name} · limit comparison`, error)],
    }),
  );
});

export const review = Effect.fn("qa.reviewRust")(function* (
  root: string,
  changes: ReadonlyArray<RustChange>,
  approve: (root: string) => Effect.Effect<boolean>,
) {
  const roots = yield* Effect.forEach(changes, (change) => cargoRoot(root, change));

  if (!(yield* approve(root)))
    return yield* new Check.Unavailable({
      message: "Build not approved. Clippy can execute project code.",
    });

  const path = yield* Path.Path;

  const changed = HashMap.fromIterable(
    Array.map(changes, (change) => [path.join(root, change.file), change] as const),
  );

  const results = yield* Effect.forEach(Array.dedupe(roots), (cwd) => {
    const name = `Clippy · ${path.relative(root, cwd) || "."} (default features)`;

    return checkWorkspace(name, cwd, (file) => HashMap.get(changed, path.resolve(cwd, file))).pipe(
      Effect.catch((error) => Effect.succeed([Check.incomplete(name, error)])),
    );
  });

  return Array.flatten(results);
});
