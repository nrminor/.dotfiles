import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Cause, ConfigProvider, Effect, Exit, FiberHandle, Layer, Scope } from "effect";
import { rexSdkLayerFromOptions } from "rex-sdk";
import { editDraft } from "./draft.ts";

// Loaded separately from the agent tools: editing never uses an agent-selected target.
export default function rexEditor(pi: ExtensionAPI) {
  const { REX_BLOCK: block, REX_SERVER: server } = process.env;
  if (!block?.startsWith("block:") || !server?.startsWith("unix:///")) return;

  const sdk = rexSdkLayerFromOptions({
    server, client: { kind: "agent", name: "pi-rex-editor" }, connectTimeout: "2 seconds",
  }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))));

  let session: Scope.Closeable | undefined;
  pi.on("session_shutdown", () => {
    // Pi awaits this hook so the layer and private draft are gone before shutdown.
    if (session) return Effect.runPromise(Scope.close(session, Exit.void));
  });
  pi.on("session_start", (_, ctx) => {
    if (ctx.mode !== "tui") return;
    session = Effect.runSync(Scope.make());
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
