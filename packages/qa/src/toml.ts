import { Effect, FileSystem, Option, Schema } from "effect";
import { ChildProcess } from "effect/process";
import * as Check from "./check.ts";
import * as Process from "./process.ts";

// Read declarations from stdin without evaluating project code. Neither parser nor
// schema diagnostics are safe to echo: unrelated keys can contain secrets.
export const read = Effect.fnUntraced(function* <A>(
  file: string,
  schema: Schema.Codec<A>,
  expected: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(file);

  if (info.type !== "File" || info.size > 1024 * 1024) {
    return yield* new Check.Failure({ message: "Expected a regular TOML file up to 1 MiB." });
  }

  const { code, stdout } = yield* Process.capture(
    ChildProcess.make("taplo", ["get", "-o", "json"], { stdin: fs.stream(file) }),
  );

  if (code !== 0) {
    return yield* new Check.Failure({ message: "Taplo could not parse the TOML file." });
  }

  const config = Schema.decodeOption(Schema.fromJsonString(schema))(stdout);

  if (Option.isNone(config)) {
    return yield* new Check.Failure({ message: `Expected ${expected}.` });
  }

  return config.value;
});
