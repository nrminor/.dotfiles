import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Cause, ConfigProvider, Effect, Exit, FiberHandle, Layer, Scope } from "effect";
import { rexSdkLayerFromOptions } from "rex-sdk";
import { Type } from "typebox";
import { annotationDescription, openAnnotation, openReview, reviewDescription } from "../../../../scripts/rex-review.ts";
import { editDraft } from "./draft.ts";

// Loaded separately from the agent tools: editing never uses an agent-selected target.
export default function rexEditor(pi: ExtensionAPI) {
  const { REX_BLOCK: block, REX_SERVER: server } = process.env;
  if (!block?.startsWith("block:") || !server?.startsWith("unix:///")) return;

  const sdk = rexSdkLayerFromOptions({
    server, client: { kind: "agent", name: "pi-rex-editor" }, connectTimeout: "2 seconds",
  }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))));

  type RunReview = (program: Effect.Effect<void>, options: { onlyIfMissing: true }) => void;
  let runReview: RunReview | undefined;
  pi.registerTool({
    name: "rex_annotate", label: "Annotate reply in Rex", description: annotationDescription,
    parameters: Type.Object({ reply: Type.Union([Type.Literal("latest"), Type.Literal("pick")]) }),
    async execute(_id, input, signal, _update, ctx) {
      if (ctx.mode !== "tui" || !session) throw new Error("Annotation requires the Pi terminal UI");
      await Effect.runPromise(openAnnotation(input, block, ctx.cwd), { signal });
      return { content: [{ type: "text", text: "Annotation requested. Finish the turn; the user will submit their draft." }], details: {} };
    },
  });

  const optional = Type.Optional(Type.String());
  pi.registerTool({
    name: "rex_review", label: "Review in Rex", description: reviewDescription,
    parameters: Type.Object({ revisions: optional, from: optional, to: optional, pr: optional, mode: optional }),
    async execute(_id, input, _signal, _update, ctx) {
      if (ctx.mode !== "tui" || !runReview) throw Error("Review requires the Pi terminal UI");
      const origin = ctx.sessionManager.getSessionId();
      const program = openReview(input, block, ctx.cwd).pipe(
        Effect.tap(message => Effect.sync(() => {
          if (message && ctx.sessionManager.getSessionId() === origin) {
            pi.sendUserMessage(message, { deliverAs: "followUp" });
          }
        })),
        Effect.catch(error => Effect.sync(() => ctx.ui.notify(String(error), "error"))),
        Effect.asVoid,
      );
      runReview(program, { onlyIfMissing: true });
      return { content: [{ type: "text", text: "Review requested. Finish the turn; feedback returns separately." }], details: {} };
    },
  });

  let session: Scope.Closeable | undefined;
  pi.on("session_shutdown", () => {
    runReview = undefined;
    // Pi awaits this hook so the layer and private draft are gone before shutdown.
    const closing = session;
    session = undefined;
    if (closing) return Effect.runPromise(Scope.close(closing, Exit.void));
  });
  pi.on("session_start", (_, ctx) => {
    if (ctx.mode !== "tui") return;
    session = Effect.runSync(Scope.make());
    runReview = Effect.runSync(FiberHandle.makeRuntime<never>().pipe(Scope.provide(session)));
    const run = Effect.runSync(FiberHandle.makeRuntime<never>().pipe(Scope.provide(session)));
    const previous = ctx.ui.getEditorComponent();

    const edit = Effect.fn("RexEditor.edit")(function* (fallback: () => void) {
      const before = ctx.ui.getEditorText();
      const after = yield* editDraft(block, ctx.cwd, before).pipe(Effect.scoped, Effect.provide(sdk));
      if (after === undefined) return fallback();
      if (after === before) return;
      if (ctx.ui.getEditorText() !== before) {
        return ctx.ui.notify("Pi draft changed while editing; kept the newer draft.", "warning");
      }
      ctx.ui.setEditorText(after);
    }, Effect.catchCause((cause) => Effect.sync(() => {
      if (Cause.hasInterruptsOnly(cause)) return;
      const reason = Cause.pretty(cause).split("\n")[0];
      ctx.ui.notify(`Rex editor: ${reason}; prompt unchanged`, "error");
    })));

    ctx.ui.setEditorComponent((tui, theme, keys) => {
      const editor = previous?.(tui, theme, keys) ?? new CustomEditor(tui, theme, keys);
      const original = editor.handleInput.bind(editor);
      editor.handleInput = (data) => {
        if (!keys.matches(data, "app.editor.external")) return original(data);
        run(edit(() => original(data)), { onlyIfMissing: true });
      };
      return editor;
    });
  });
}
