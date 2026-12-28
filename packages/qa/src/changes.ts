import {
  Array,
  Effect,
  FileSystem,
  Iterable,
  Match,
  Option,
  Path,
  Result,
  Schema,
  String,
} from "effect";
import { Digest } from "effect/crypto";
import * as Check from "./check.ts";
import * as Git from "./git.ts";
import * as Jujutsu from "./jujutsu.ts";

const LineRange = Schema.Struct({ start: Schema.Int, end: Schema.Int });

const Edits = Schema.TaggedUnion({
  WholeFile: {},
  Hunks: { ranges: Schema.NonEmptyArray(LineRange) },
});

const source = { file: Schema.NonEmptyString, edits: Edits };

export const SourceChange = Schema.TaggedUnion({
  Rust: source,
  TypeScript: { ...source, dialect: Schema.Literals(["TypeScript", "Tsx"]) },
});

export type SourceChange = typeof SourceChange.Type;

// Unified diff hunks are in source order. Report a diagnostic once, at its first edited line.
export const firstEditedLine = ({ edits }: SourceChange, start: number, end: number) =>
  Edits.match(edits, {
    WholeFile: () => Option.some(start),
    Hunks: ({ ranges }) =>
      Array.findFirst(ranges, (range) => range.start <= end && start <= range.end).pipe(
        Option.map((range) => Math.max(start, range.start)),
      ),
  });

export const touches = (change: SourceChange, line: number) =>
  Option.isSome(firstEditedLine(change, line, line));

const sourceChange = (file: string, edits: typeof Edits.Type) =>
  Match.value(file).pipe(
    Match.when(String.endsWith(".rs"), () => SourceChange.cases.Rust.make({ file, edits })),
    Match.when(String.endsWith(".tsx"), () =>
      SourceChange.cases.TypeScript.make({ file, edits, dialect: "Tsx" }),
    ),
    Match.whenOr(String.endsWith(".ts"), String.endsWith(".mts"), String.endsWith(".cts"), () =>
      SourceChange.cases.TypeScript.make({ file, edits, dialect: "TypeScript" }),
    ),
    Match.option,
  );

const parseRange = Effect.fnUntraced(function* (header: string) {
  const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(header);

  if (!match) return yield* new Check.Failure({ message: "Malformed unified diff hunk." });

  const start = Number(match[1]);
  const count = Number(match[2] ?? 1);

  return count === 0
    ? Option.none()
    : Option.some(LineRange.make({ start, end: start + count - 1 }));
});

// Only the first +++ header before the first hunk is a filename. Added source can look like a header.
const parseFile = Effect.fnUntraced(function* (section: string) {
  const [header, ...hunks] = section.split(/(?=^@@ )/m);

  const file = /^\+\+\+ (.+)$/m
    .exec(header ?? "")?.[1]
    ?.replace(/^b\//, "")
    .replace(/\t$/, "");

  if (!file || Array.isArrayEmpty(hunks)) return Option.none<SourceChange>();

  if (file.startsWith('"'))
    return yield* new Check.Failure({ message: "Cannot review a quoted diff path." });

  const parsed = yield* Effect.forEach(hunks, parseRange);

  return Array.match(Array.getSomes(parsed), {
    onEmpty: () => Option.none<SourceChange>(),
    onNonEmpty: (ranges) => sourceChange(file, Edits.cases.Hunks.make({ ranges })),
  });
});

export const changedLines = Effect.fnUntraced(function* (patch: string) {
  const sections = Array.drop(patch.split(/^diff --git /m), 1);
  const parsed = yield* Effect.forEach(sections, parseFile);

  return Array.getSomes(parsed);
});

const Checkout = Schema.TaggedUnion({
  Jujutsu: { root: Schema.String },
  Git: { root: Schema.String },
});

const ancestors = (start: string, path: Path.Path) =>
  Iterable.unfold(Option.some(start), (next) =>
    Option.map(next, (root) => {
      const parent = path.dirname(root);

      return [root, parent === root ? Option.none<string>() : Option.some(parent)] as const;
    }),
  );

// A colocated checkout has both markers. Prefer jj at the nearest root.
const detectCheckout = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (yield* fs.exists(path.join(root, ".jj")))
    return Result.succeed<typeof Checkout.Type>(Checkout.cases.Jujutsu.make({ root }));

  if (yield* fs.exists(path.join(root, ".git")))
    return Result.succeed<typeof Checkout.Type>(Checkout.cases.Git.make({ root }));

  return Result.failVoid;
});

export const findRoot = Effect.fn("qa.findRoot")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const start = yield* fs.realPath(cwd);
  const found = yield* Effect.findFirstFilter(ancestors(start, path), detectCheckout);

  return yield* Option.match(found, {
    onSome: Effect.succeed,
    onNone: () => new Check.Unavailable({ message: "Not in a jj or Git checkout." }),
  });
});

const fingerprint = Effect.fnUntraced(function* (root: string, change: SourceChange) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const file = change.file;
  const target = path.join(root, file);
  const direct = !path.isAbsolute(file) && path.relative(root, target) === file;

  if (!direct || file.startsWith("../") || (yield* fs.realPath(target)) !== target) {
    return yield* new Check.Failure({ message: "Cannot review indirect path " + file });
  }

  const info = yield* fs.stat(target);

  const regular = Match.value(info.type).pipe(
    Match.when("File", () => true),
    Match.whenOr(
      "Directory",
      "SymbolicLink",
      "BlockDevice",
      "CharacterDevice",
      "FIFO",
      "Socket",
      "Unknown",
      () => false,
    ),
    Match.exhaustive,
  );

  if (!regular || info.size > 4 * 1024 * 1024) {
    return yield* new Check.Failure({
      message: "Expected a regular source file up to 4 MiB: " + file,
    });
  }

  const content = yield* fs.readFile(target);
  const hash = yield* digest.digestHex(Digest.sha256, content);

  return file + "\0" + hash;
});

export const snapshot = Effect.fn("qa.snapshot")(function* (checkout: typeof Checkout.Type) {
  const { patch, extra } = yield* Checkout.match(checkout, {
    Git: ({ root }) => Git.diff(root),
    Jujutsu: ({ root }) => Jujutsu.diff(root),
  });

  const tracked = yield* changedLines(patch);
  const wholeFile = Edits.cases.WholeFile.make({});
  const added = Array.getSomes(Array.map(extra, (file) => sourceChange(file, wholeFile)));
  const files = Array.appendAll(tracked, added);

  const hashes = yield* Effect.forEach(files, (change) => fingerprint(checkout.root, change), {
    concurrency: 4,
  });

  const digest = yield* Digest.Digest;
  const evidence = new TextEncoder().encode([patch, ...hashes].join("\0"));
  const revision = yield* digest.digestHex(Digest.sha256, evidence);

  return { files, revision };
}, Effect.provide(Digest.layerWebCrypto));
