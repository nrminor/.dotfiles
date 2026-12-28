import { Array, Effect, FileSystem, Path, Record, Schema, Struct } from "effect";
import * as Check from "./check.ts";
import * as Toml from "./toml.ts";

const settings = {
  "clippy::fn_params_excessive_bools": "max-fn-params-bools",
  "clippy::too_many_arguments": "too-many-arguments-threshold",
  "clippy::excessive_nesting": "excessive-nesting-threshold",
} as const;

const hasLimit = Schema.is(Schema.Literals(Record.keys(settings)));

const Setting = Schema.Literals(Record.values(settings));

const Personal = Schema.Record(Setting, Check.Limit);

const Declared = Schema.Record(Setting, Schema.optionalKey(Check.Limit));

// A workspace file declares thresholds. It cannot establish which options a
// project command used, whether a lint was enabled, or whether that run passed.
export const annotate = Effect.fnUntraced(function* (
  cwd: string,
  policy: string,
  findings: ReadonlyArray<Check.Finding>,
) {
  if (!Array.some(findings, ({ rule }) => hasLimit(rule))) return findings;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* fs.readDirectory(cwd);

  const [source, other] = Array.filter([".clippy.toml", "clippy.toml"], (name) =>
    Array.contains(files, name),
  );

  if (!source) return findings;

  if (other) {
    return yield* new Check.Failure({ message: "Found both .clippy.toml and clippy.toml." });
  }

  const declared = yield* Toml.read(
    path.join(cwd, source),
    Declared,
    `nonnegative integer limits in ${source}`,
  );

  const personal = yield* Toml.read(policy, Personal, "all three personal Clippy limits");

  return Array.map(findings, (finding) => {
    if (!hasLimit(finding.rule)) return finding;

    const setting = settings[finding.rule];
    const value = declared[setting];

    if (value === undefined || value === personal[setting]) return finding;

    const limit = { source, setting, declared: value, personal: personal[setting] };

    return new Check.Finding(Struct.assign(finding, { limit }));
  });
});
