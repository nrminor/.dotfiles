import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { openReview, Review } from "../../../../scripts/rex-review.ts"
import type { Plugin } from "@opencode/plugin/tui"
import { Cause, ConfigProvider, Effect, Exit, FiberHandle, Layer, Schema, Scope } from "effect"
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

const isCompletedReview = Schema.is(Schema.Struct({
  tool: Schema.Literal("rex_review"),
  status: Schema.Literal("completed"),
  metadata: Schema.Struct({ rexReview: Schema.String }),
}))

// Code Mode reports one success for the whole batch. Never guess between reviews.
function reviewRequest(metadata?: Record<string, unknown>) {
  const calls = metadata?.toolCalls
  if (!Array.isArray(calls)) return metadata?.rexReview
  const reviews = calls.filter(isCompletedReview)
  if (reviews.length === 1) return reviews[0].metadata.rexReview
}

// Match a local prompt submission, not merely an open session: iOS shares the server.
export function listenForReviews(ctx: Plugin.Context, block: string, scope: Scope.Scope, launch = openReview) {
  const runReview = Effect.runSync(FiberHandle.makeRuntime<never>().pipe(Scope.provide(scope)))
  let submission: { text: string; route: string; at: number } | undefined
  let origin: string | undefined
  function remember(key: { name: string; shift?: boolean }) {
    if (key.name !== "return" || key.shift) return
    const text = ctx.renderer.currentFocusedEditor?.plainText.trim()
    submission = text ? { text, route: promptLocation(ctx), at: Date.now() } : undefined
  }
  ctx.renderer.keyInput.prependListener("keypress", remember)
  const offPrompt = ctx.data.on("session.inbox.enqueued", ({ data }) => {
    if (data.item.type !== "user") return
    if (origin === data.sessionID) origin = undefined
    if (!submission || Date.now() - submission.at > 10000) return
    if (submission.route !== "home" && submission.route !== data.sessionID) return
    if (submission.text !== data.item.payload.text.trim()) return
    origin = data.sessionID
    submission = undefined
  })
  const offTool = ctx.data.on("session.tool.success", ({ data, location }) => {
    const sessionID = data.sessionID
    if (origin !== sessionID || promptLocation(ctx) !== sessionID) return
    const request = reviewRequest(data.metadata)
    if (typeof request !== "string") return
    const session = ctx.data.session.get(sessionID)
    if (!session || session.parentID) return
    origin = undefined
    const cwd = location?.directory ?? ctx.location?.directory ?? ctx.data.location.default().directory
    const program = Schema.decodeUnknownEffect(Schema.fromJsonString(Review))(request).pipe(
      Effect.flatMap(input => launch(input, block, cwd)),
      Effect.tap(text => text
        ? Effect.tryPromise(() => ctx.client.session.prompt({ sessionID, text, delivery: "queue" }))
        : Effect.void),
      Effect.catch(error => Effect.sync(() => {
        ctx.ui.toast.show({ message: `Rex review: ${error}`, variant: "error" })
      })),
    )
    runReview(program, { onlyIfMissing: true })
  })
  return () => {
    ctx.renderer.keyInput.removeListener("keypress", remember)
    offPrompt()
    offTool()
  }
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
    const stopReviews = listenForReviews(ctx, block, scope)
    return () => {
      stopReviews()
      return Effect.runPromise(Scope.close(scope, Exit.void))
    }
  },
} satisfies Plugin.Definition
