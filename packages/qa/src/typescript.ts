import { Array, Effect, FileSystem, Match, Path, Result, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import * as Changes from "./changes.ts";
import * as Check from "./check.ts";
import * as Process from "./process.ts";

type TypeScriptChange = typeof Changes.SourceChange.cases.TypeScript.Type;

const policy = new URL("../policy/typescript", import.meta.url);

const Assertion = Schema.Literals(["no-chained-type-assertions", "no-non-null-assertion"]);

const AdvisoryRule = Schema.Literals([
  ...Assertion.literals,
  "no-explicit-any",
  "no-manual-tag-comparison",
  "throw-in-effect-gen",
]);

const Rule = Schema.Literals(["parse-error", ...AdvisoryRule.literals]);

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

  const [diagnostics, errors] = Array.partition(matches, ({ ruleId, message, range }) => {
    // The asserted expression may start many lines before its final cast or postfix !.
    const line = (Schema.is(Assertion)(ruleId) ? range.end : range.start).line + 1;
    const file = change.file;

    return Match.value(ruleId).pipe(
      Match.when("parse-error", () => Result.fail(`${file}:${line}`)),
      Match.when(Schema.is(AdvisoryRule), (rule) => {
        const finding = new Check.Finding({ file, line, rule, message });

        return Result.succeed(finding);
      }),
      Match.exhaustive,
    );
  });

  // A broken parse can hide a finding even when the error itself is outside the diff.
  return {
    findings: Array.filter(diagnostics, (finding) => Changes.touches(change, finding.line)),
    errors,
  };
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
    Tsx: typescript.replaceAll(/^language: TypeScript$/gm, "language: Tsx"),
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
