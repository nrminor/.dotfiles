import { Array, Effect, FileSystem, Path, pipe, Record, Schema } from "effect";
import * as Check from "./check.ts";
import * as Toml from "./toml.ts";

const Config = Schema.Struct({
  tasks: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

export const configured = Effect.fnUntraced(function* (file: string) {
  const config = yield* Toml.read(file, Config, "a TOML tasks table");

  return Record.keys(config.tasks ?? {});
});

export const directories = Schema.Literals([
  ".mise/tasks",
  "mise/tasks",
  "mise-tasks",
  ".mise-tasks",
  ".config/mise/tasks",
]);

// An executable check.txt is a task named check.txt, not check.
const extensions = [
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".nu",
  ".py",
  ".js",
  ".ts",
  ".pl",
  ".rb",
  ".ps1",
];

const taskName = (namespace: string, stem: string) => {
  if (!namespace) return stem;

  return stem === "_default" ? namespace : `${namespace}:${stem}`;
};

const scripts = (
  path: Path.Path,
  entries: ReadonlyArray<FileSystem.DirectoryEntry>,
  namespace = "",
) =>
  pipe(
    entries,
    Array.filter((entry) => entry.type === "File"),
    Array.map(({ name: file }) => {
      const { name, ext } = path.parse(file);
      const stem = Array.contains(extensions, ext) ? name : file;

      return { namespace, file, task: taskName(namespace, stem) };
    }),
  );

export const fileTasks = Effect.fnUntraced(function* (
  directory: string,
  tasks: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const actual = yield* fs
    .realPath(directory)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));

  if (!actual) return Array.empty<string>();

  if (actual !== directory) {
    return yield* new Check.Failure({ message: "Cannot inspect an indirect task directory." });
  }

  // Conventional checks need at most one namespace. Never descend into arbitrary trees.
  const entries = yield* fs.readDirectoryEntries(directory);

  const folders = Array.filter(
    entries,
    (entry) =>
      entry.type === "Directory" && Array.some(tasks, (name) => name.split(":")[0] === entry.name),
  );

  const nested = yield* Effect.forEach(folders, ({ name }) =>
    fs
      .readDirectoryEntries(path.join(directory, name))
      .pipe(Effect.map((files) => scripts(path, files, name))),
  );

  const matches = pipe(
    scripts(path, entries),
    Array.appendAll(Array.flatten(nested)),
    Array.filter(({ task }) => Array.contains(tasks, task)),
  );

  const executable = yield* Effect.filter(matches, ({ namespace, file }) =>
    fs
      .lstat(path.join(directory, namespace, file))
      .pipe(Effect.map((info) => info.type === "File" && (info.mode & 0o111) !== 0)),
  );

  return Array.map(executable, ({ task }) => task);
});
