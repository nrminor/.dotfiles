import { Effect } from "effect";
import { ChildProcess } from "effect/process";
import * as Process from "./process.ts";

export const diff = Effect.fn("qa.jjDiff")(function* (root: string) {
  const command = ChildProcess.make(
    "jj",
    ["diff", "--git", "--context", "0", "--color", "never", "--no-pager"],
    {
      cwd: root,
      stdin: "ignore",
      forceKillAfter: "2 seconds",
    },
  );

  const patch = yield* Process.readOutput(command);

  return { patch, extra: [] };
});
