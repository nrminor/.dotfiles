import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { NodeServices } from "@effect/platform-node";
import { Effect, ManagedRuntime } from "effect";
import * as Format from "./src/format.ts";
import * as QA from "./src/review.ts";

const qa = (pi: ExtensionAPI) => {
  const runtime = ManagedRuntime.make(NodeServices.layer);
  pi.on("session_shutdown", () => runtime.dispose());
  pi.registerCommand("qa", {
    description:
      "Review Rust and TypeScript changes and list local checks without running tasks or calling models",
    handler: (_args, ctx) => {
      const program = QA.review(ctx.cwd, (root) => {
        if (!ctx.hasUI) return Effect.succeed(false);

        return Effect.promise(() =>
          ctx.ui.confirm(
            "Run Cargo Clippy?",
            `${root}\nCargo can run build scripts and procedural macros and write build artifacts. ` +
              "Use only in a trusted checkout. This grants permission for one run.",
          ),
        );
      }).pipe(
        Effect.map(Format.summarize),
        Effect.tap(({ text, incomplete }) =>
          Effect.sync(() => ctx.ui.notify(text, incomplete ? "warning" : "info")),
        ),
        Effect.asVoid,
      );

      return runtime.runPromise(program, { signal: ctx.signal });
    },
  });
};

export default qa;
