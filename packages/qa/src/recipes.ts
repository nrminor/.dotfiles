import { Array, Effect, FileSystem, Option, Path, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import * as Check from "./check.ts";
import * as Process from "./process.ts";

const Match = Schema.Struct({
  ruleId: Schema.Literals(["task", "parse-error"]),
  text: Schema.String,
});

const decode = Schema.decodeOption(Schema.fromJsonString(Schema.Array(Match)));

const cache = new URL("../node_modules/.cache/pi-qa/", import.meta.url);

const policy = new URL("../policy/recipes/", import.meta.url);

// Even listing targets through make can evaluate project code. Use stdin and an
// explicit QA-owned config: custom grammar libraries execute native code.
export const names = Effect.fn("qa.recipeNames")(function* (
  file: string,
  language: "make" | "just",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* path.fromFileUrl(cache);
  const directory = path.join(base, language);
  const config = path.join(directory, "sgconfig.yml");

  if (!(yield* fs.exists(config))) {
    return yield* new Check.Unavailable({
      message: `Missing ${language} grammar. Run mise run deps:qa-grammars in the QA checkout.`,
    });
  }

  const rules = yield* path.fromFileUrl(policy);
  const rule = path.join(rules, language + ".yml");
  const query = yield* fs.stream(rule).pipe(Stream.decodeText(), Stream.mkString);

  const errors = `id: parse-error
language: ${language}
severity: hint
rule: { kind: ERROR }`;

  const command = ChildProcess.make(
    "ast-grep",
    [
      "scan",
      "--stdin",
      "--json=compact",
      "--config",
      config,
      "--custom-languages",
      "allow",
      "--inline-rules",
      query + "---\n" + errors,
    ],
    { cwd: directory, stdin: fs.stream(file), forceKillAfter: "2 seconds" },
  );

  const { code, stdout } = yield* Process.capture(command);
  const matches = decode(stdout);

  if (code !== 0 || Option.isNone(matches)) {
    return yield* new Check.Failure({
      message: `Could not scan ${language} recipes with ast-grep.`,
    });
  }

  if (Array.some(matches.value, ({ ruleId }) => ruleId === "parse-error")) {
    return yield* new Check.Failure({ message: "Incomplete syntax tree." });
  }

  return Array.map(matches.value, ({ text }) => text);
});
