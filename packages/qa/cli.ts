import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import * as Format from "./src/format.ts";
import * as QA from "./src/review.ts";

const directory = Argument.Directory("directory", { mustExist: true }).pipe(
  Argument.withDefault("."),
);

const allowBuild = Flag.Boolean("allow-build").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Allow Cargo Clippy to run build scripts and procedural macros. Requires a current lockfile and cached dependencies.",
  ),
);

const qa = Command.make(
  "qa",
  { directory, allowBuild },
  Effect.fn("qa.cli")(function* (options) {
    const report = yield* QA.review(options.directory, () => Effect.succeed(options.allowBuild));
    const { text, count, incomplete } = Format.summarize(report);

    yield* Console.log(text);
    process.exitCode = incomplete ? 2 : Number(count > 0);
  }),
).pipe(
  Command.withDescription(
    "Review changed Rust and TypeScript lines in a jj or Git checkout. " +
      "Look for common checks without running them. Use Taplo for mise tasks and Clippy limits, and QA's pinned grammars for just and make. " +
      "Exit 0: no personal findings, 1: advisory findings, 2: incomplete or invalid request.",
  ),
);

const main = Command.run(qa, { version: "0.1.0" }).pipe(
  Effect.catch(() =>
    Effect.sync(() => {
      process.exitCode = 2;
    }),
  ),
  Effect.provide(NodeServices.layer),
);

NodeRuntime.runMain(main);
