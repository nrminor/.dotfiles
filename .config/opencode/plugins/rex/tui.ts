import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import type { Plugin } from "@opencode/plugin/tui"
import { Cause, ConfigProvider, Effect, Exit, FiberHandle, Layer, Scope } from "effect"
import { rexSdkLayerFromOptions } from "rex-sdk"
import { editDraft } from "./draft.ts"

// The renderer exposes the focused edit buffer, but only textareas expose extmarks.
// A mark can represent an entire paste or attachment, not just the displayed text.
type Editor = NonNullable<Plugin.Context["renderer"]["currentFocusedEditor"]> & {
  readonly extmarks?: { getAll(): readonly unknown[] }
}

function plainPrompt(ctx: Plugin.Context) {
  const editor: Editor | null = ctx.renderer.currentFocusedEditor
  if (!editor || editor.extmarks?.getAll().length !== 0) return
  if (!ctx.keymap.commands().some((command) => command.id === "prompt.editor")) return
  return editor
}

function promptLocation(ctx: Plugin.Context) {
  const route = ctx.ui.router.current()
  return route.type === "session" ? route.sessionID : route.type
}

// Decide synchronously: returning false from the keymap lets OpenCode handle structured prompts.
export function promptEdit(ctx: Plugin.Context, block: string) {
  const editor = plainPrompt(ctx)
  if (!editor) return
  const location = promptLocation(ctx)
  const before = editor.plainText
  const cwd = ctx.location?.directory ?? ctx.data.location.default().directory

  return Effect.gen(function* () {
    const after = yield* editDraft(block, cwd, before)
    if (location !== promptLocation(ctx) || plainPrompt(ctx) !== editor || editor.plainText !== before) {
      return ctx.ui.toast.show({ variant: "warning", message: "Prompt changed while editing; kept the current draft." })
    }
    if (after === undefined) return ctx.keymap.dispatch("prompt.editor")
    if (after === before) return
    editor.replaceText(after)
    editor.gotoBufferEnd()
  })
}

export default {
  id: "dotfiles.rex-editor",
  setup(ctx) {
    const { REX_BLOCK: block, REX_SERVER: server } = process.env
    if (!block?.startsWith("block:") || !server?.startsWith("unix:///")) return

    // The TUI's own terminal is the only target. Never use a server-side tool binding.
    const sdk = rexSdkLayerFromOptions({
      server, client: { kind: "agent", name: "opencode-rex-editor" }, connectTimeout: "2 seconds",
    }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))))
    const scope = Effect.runSync(Scope.make())
    const run = Effect.runSync(FiberHandle.makeRuntime<never>().pipe(Scope.provide(scope)))

    const services = Layer.merge(sdk, NodeFileSystem.layer)
    const failed = (cause: Cause.Cause<unknown>) => Effect.sync(() => {
      if (Cause.hasInterruptsOnly(cause)) return
      ctx.ui.toast.show({ variant: "error", title: "Rex editor", message: Cause.pretty(cause).split("\n")[0] })
    })

    ctx.keymap.layer(() => ({
      priority: 100,
      commands: [{
        id: "rex.edit-prompt", title: "Edit prompt in floating Neovim", bind: "<leader>e",
        run() {
          const edit = promptEdit(ctx, block)
          if (!edit) return false
          const program = edit.pipe(Effect.scoped, Effect.provide(services), Effect.catchCause(failed))
          run(program, { onlyIfMissing: true })
        },
      }],
    }))
    return () => Effect.runPromise(Scope.close(scope, Exit.void))
  },
} satisfies Plugin.Definition
