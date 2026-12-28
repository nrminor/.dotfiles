import { Array, Effect, FileSystem, Option, Path, Record, Schema } from "effect";
import { ChildProcess } from "effect/process";
import * as Check from "./check.ts";
import * as Process from "./process.ts";

const Source = Schema.Literals(["mise.toml", ".mise.toml"]);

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

const decodeConfig = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({ tasks: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
  ),
);

const inspect = Effect.fnUntraced(function* (root: string, source: typeof Source.Type) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, source);
  const info = yield* fs.lstat(file);

  if (info.type !== "File" || info.size > 1024 * 1024) {
    return yield* new Check.Failure({ message: "Expected a regular task file up to 1 MiB." });
  }

  // Parse stdin, not the project. Even listing tasks through the runner can evaluate code.
  const { code, stdout } = yield* Process.capture(
    ChildProcess.make("taplo", ["get", "-o", "json"], { stdin: fs.stream(file) }),
  );

  if (code !== 0) {
    return yield* new Check.Failure({ message: "Taplo could not parse the task file." });
  }

  // Parser diagnostics may contain secrets from unrelated configuration.
  const config = decodeConfig(stdout);

  if (Option.isNone(config)) {
    return yield* new Check.Failure({ message: "Expected a TOML tasks table." });
  }

  return Record.keys(config.value.tasks ?? {});
});

export const discover = Effect.fn("qa.discoverTasks")(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const files = yield* fs.readDirectory(root);
    const sources = Array.filter(Source.literals, (source) => Array.contains(files, source));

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
