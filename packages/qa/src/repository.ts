import { Array, Effect, FileSystem, flow, Path, Predicate, Schema, Stream, String } from "effect";
import * as Check from "./check.ts";
import * as Mise from "./mise.ts";

const Config = Schema.Literals(["mise.toml", ".mise.toml"]);

const Justfile = Schema.Literals(["justfile", "Justfile", ".justfile"]);

const Source = Schema.Literals([
  ...Config.literals,
  ...Mise.directories.literals,
  ...Justfile.literals,
  "GNUmakefile",
  "makefile",
  "Makefile",
]);

// Only report conventional entry points, never arbitrary commands or descriptions.
const Task = Schema.Literals([
  "check",
  "check:all",
  "check:fast",
  "check:offline",
  "ci",
  "fmt:check",
  "lint",
  "test",
  "typecheck",
  "validate",
  "verify",
]);

export const Candidates = Schema.Struct({
  source: Source,
  names: Schema.NonEmptyArray(Task),
});

// Only consider literal, unindented headers with no required arguments. Do not
// ask make or just to list recipes: even a dry run can evaluate project code.
const justRecipes = flow(
  String.replace(/("""|'''|```)[\s\S]*?\1/g, ""),
  String.linesIterator,
  Array.fromIterable,
  Array.flatMapNullishOr((line) => /^@?([\w-]+)[ \t]*:(?!=)/.exec(line)?.[1]),
);

const makeTargets = (text: string) => {
  const lines = String.linesIterator(text.replace(/\\\r?\n/g, " "));

  // Make's multiline variables can contain both recipe lookalikes and nested definitions.
  const [, targets] = Array.mapAccum(lines, 0, (depth, line) => {
    if (/^ *(?:(?:override|export)[ \t]+)?define[ \t]+/.test(line)) return [depth + 1, undefined];

    if (/^ *endef\b/.test(line)) return [Math.max(0, depth - 1), undefined];

    const target = depth === 0 ? /^([\w-]+)[ \t]*:(?![:=]*=)/.exec(line)?.[1] : undefined;

    return [depth, target];
  });

  return Array.filter(targets, Predicate.isString);
};

const inspect = Effect.fnUntraced(function* (root: string, source: typeof Source.Type) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, source);

  if (Schema.is(Mise.directories)(source)) return yield* Mise.fileTasks(file, Task.literals);

  const info = yield* fs.lstat(file);

  if (info.type !== "File" || info.size > 1024 * 1024) {
    return yield* new Check.Failure({ message: "Expected a regular task file up to 1 MiB." });
  }

  if (Schema.is(Config)(source)) return yield* Mise.configured(file);

  return yield* fs
    .stream(file)
    .pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.map(Schema.is(Justfile)(source) ? justRecipes : makeTargets),
    );
});

export const discover = Effect.fn("qa.discoverTasks")(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const files = yield* fs.readDirectory(root);

    const sources = Array.filter(Source.literals, (source) =>
      Array.some(files, (name) => source === name || source.startsWith(name + "/")),
    );

    const [groups, failures] = yield* Effect.partition(
      sources,
      (source) =>
        inspect(root, source).pipe(
          Effect.mapBoth({
            onSuccess: (names) => ({ source, names }),
            onFailure: (error) => Check.incomplete(`Task discovery (${source})`, error),
          }),
        ),
      { concurrency: 2 },
    );

    const candidates = Array.flatMap(groups, ({ source, names }) => {
      const checks = Array.filter(Task.literals, (task) => Array.contains(names, task));

      return Array.isArrayNonEmpty(checks) ? [Candidates.make({ source, names: checks })] : [];
    });

    return { candidates, failures };
  },
  Effect.catch((error) =>
    Effect.succeed({ candidates: [], failures: [Check.incomplete("Task discovery", error)] }),
  ),
);
