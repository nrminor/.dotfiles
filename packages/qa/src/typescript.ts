import { Array, Effect, FileSystem, Path, Result, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import * as Changes from "./changes.ts";
import * as Check from "./check.ts";
import * as Process from "./process.ts";

type TypeScriptChange = typeof Changes.SourceChange.cases.TypeScript.Type;

const policy = new URL("../policy/typescript", import.meta.url);

const Assertion = Schema.Literals(["no-chained-type-assertions", "no-non-null-assertion"]);

const Syntax = Schema.Literals([
  ...Assertion.literals,
  "no-explicit-any",
  "no-manual-tag-comparison",
]);

const EffectCall = Schema.Literals([
  "discarded-fiber",
  "effect-try-without-catch",
  "global-error-in-effect-failure",
  "no-unbounded-retry",
  "throw-in-effect-gen",
]);

const advisories = [...Syntax.literals, ...EffectCall.literals] as const;

const Rule = Schema.Literals(["parse-error", "effect-import", ...advisories]);

const isAssertion = Schema.is(Assertion);

const Position = Schema.Struct({ line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) });

const AstMatch = Schema.Struct({
  ruleId: Rule,
  message: Schema.NonEmptyString,
  range: Schema.Struct({ start: Position, end: Position }),
});

const decodeMatches = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(AstMatch)));

const scan = Effect.fnUntraced(function* (root: string, rules: string, change: TypeScriptChange) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const input = fs.stream(path.join(root, change.file));

  const command = ChildProcess.make(
    "ast-grep",
    ["scan", "--stdin", "--json=compact", "--custom-languages", "ignore", "--inline-rules", rules],
    { cwd: root, stdin: input, forceKillAfter: "2 seconds" },
  );

  const output = yield* Process.readOutput(command);
  const matches = yield* decodeMatches(output);

  // Imports and parse errors are file-level evidence, even outside the changed lines.
  const byRule = Array.groupBy(matches, (match) => match.ruleId);
  const file = change.file;
  const rulesInScope = byRule["effect-import"] ? advisories : Syntax.literals;

  const findings = Array.flatMap(rulesInScope, (rule) =>
    Array.filterMap(byRule[rule] ?? [], ({ range, message }) => {
      // The asserted expression may start many lines before its final cast or postfix !.
      const line = (isAssertion(rule) ? range.end : range.start).line + 1;

      if (!Changes.touches(change, line)) return Result.failVoid;

      const finding = new Check.Finding({ file, line, rule, message });

      return Result.succeed(finding);
    }),
  );

  const errors = Array.map(
    byRule["parse-error"] ?? [],
    ({ range }) => `${file}:${range.start.line + 1}`,
  );

  return { findings, errors };
});

export const review = Effect.fn("qa.reviewTypeScript")(function* (
  root: string,
  changes: ReadonlyArray<TypeScriptChange>,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* path.fromFileUrl(policy);

  const documents = yield* Effect.forEach(Rule.literals, (id) =>
    fs.stream(path.join(directory, `${id}.yml`)).pipe(Stream.decodeText(), Stream.mkString),
  );

  const typescript = Array.join(documents, "---\n");

  // ast-grep takes the stdin grammar from each YAML document, not the source filename.
  const rules = {
    TypeScript: typescript,
    Tsx: typescript.replaceAll("\nlanguage: TypeScript", "\nlanguage: Tsx"),
  };

  const results = yield* Effect.forEach(
    changes,
    (change) => scan(root, rules[change.dialect], change),
    { concurrency: 4 },
  );

  const findings = Array.flatMap(results, (result) => result.findings);
  const errors = Array.flatMap(results, (result) => result.errors);
  const name = "TypeScript / Effect · syntax";

  return Array.match(errors, {
    onEmpty: () => Check.completed(name, findings),
    onNonEmpty: (locations) =>
      Check.failed(name, "Incomplete syntax tree: " + locations.join(", "), findings),
  });
});
