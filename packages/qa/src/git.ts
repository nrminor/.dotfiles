import { Effect } from "effect";
import { ChildProcess } from "effect/process";
import * as Check from "./check.ts";
import * as Process from "./process.ts";

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  ChildProcess.make("git", args, { cwd, stdin: "ignore", forceKillAfter: "2 seconds" });

export const diff = Effect.fn("qa.gitDiff")(function* (root: string) {
  const head = yield* Process.capture(git(root, "rev-parse", "--verify", "--quiet", "HEAD"));

  if (head.code > 1) return yield* new Check.Failure({ message: head.stderr });

  const patchCommand = git(
    root,
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--find-renames",
    "--unified=0",
    "--inter-hunk-context=0",
    "HEAD",
    "--",
  );

  // Before the first commit, staged files have no baseline either.
  const cached = head.code === 0 ? [] : ["--cached"];
  const files = git(root, "ls-files", "-z", "--others", "--exclude-standard", ...cached);
  const patch = head.code === 0 ? yield* Process.readOutput(patchCommand) : "";
  const extra = yield* Process.readOutput(files);

  return { patch, extra: extra.split("\0") };
});
