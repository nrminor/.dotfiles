import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { Annotation, openAnnotation, openReview, Review } from "../../../../scripts/rex-review.ts"
import type { Plugin } from "@opencode/plugin/tui"
import { Array, Cause, ConfigProvider, Effect, Exit, FiberHandle, Layer, Match, Option, Predicate, Schema, Scope } from "effect"
import { constVoid } from "effect/Function"
import { rexSdkLayerFromOptions } from "rex-sdk"
import { editDraft } from "./draft.ts"

// The renderer exposes the focused edit buffer, but only textareas expose extmarks.
// A mark can represent an entire paste or attachment, not just the displayed text.
type Editor = NonNullable<Plugin.Context["renderer"]["currentFocusedEditor"]> & {
  readonly extmarks?: { getAll(): readonly unknown[] }
}

const plainPrompt = (ctx: Plugin.Context) => {
  const editor: Editor | null = ctx.renderer.currentFocusedEditor
  if (!editor || editor.extmarks?.getAll().length !== 0) return
  if (!ctx.keymap.commands().some((command) => command.id === "prompt.editor")) return
  return editor
}

const promptLocation = Match.fn((ctx: Plugin.Context) => ctx.ui.router.current()).pipe(
  Match.when({ type: "session" }, session => session.sessionID),
  Match.orElse(other => other.type),
)

// Decide synchronously: returning false from the keymap lets OpenCode handle structured prompts.
export const promptEdit = (ctx: Plugin.Context, block: string) => {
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

const ReviewMetadata = Schema.Struct({
  rexReview: Schema.fromJsonString(Review),
  rexAnnotation: Schema.optionalKey(Schema.Never),
})
const AnnotationMetadata = Schema.Struct({
  rexAnnotation: Schema.fromJsonString(Annotation),
  rexReview: Schema.optionalKey(Schema.Never),
})
const Metadata = Schema.Union([ReviewMetadata, AnnotationMetadata])
const decodeDirect = Schema.decodeUnknownOption(Metadata)

const ReviewRequest = Schema.TaggedStruct("Review", { input: Review })
const AnnotationRequest = Schema.TaggedStruct("Annotation", { input: Annotation })
type Request = typeof ReviewRequest.Type | typeof AnnotationRequest.Type

const toRequest = Match.type<typeof Metadata.Type>().pipe(
  Match.when({ rexReview: Match.defined }, ({ rexReview }) => ReviewRequest.make({ input: rexReview })),
  Match.orElse(({ rexAnnotation }) => AnnotationRequest.make({ input: rexAnnotation })),
)

// Count completed popup calls before parsing their payloads. A malformed second
// request must not make an ambiguous Code Mode batch look unambiguous.
const completedPopup = Schema.is(Schema.Struct({
  status: Schema.Literal("completed"),
  tool: Schema.Literals(["rex_review", "rex_annotate"]),
}))
const decodeSingle = Schema.decodeUnknownOption(Schema.Tuple([Schema.Union([
  Schema.Struct({ tool: Schema.Literal("rex_review"), metadata: ReviewMetadata }),
  Schema.Struct({ tool: Schema.Literal("rex_annotate"), metadata: AnnotationMetadata }),
])]))
const decodeBatch = Schema.decodeUnknownOption(Schema.Struct({
  toolCalls: Schema.Array(Schema.Unknown),
  rexReview: Schema.optionalKey(Schema.Never),
  rexAnnotation: Schema.optionalKey(Schema.Never),
}))

const reviewMetadata = Match.type<unknown>().pipe(
  Match.when({ toolCalls: Match.any }, batch => decodeBatch(batch).pipe(
    Option.map(({ toolCalls }) => Array.filter(toolCalls, completedPopup)),
    Option.flatMap(decodeSingle),
    Option.map(([call]) => call.metadata),
  )),
  Match.orElse(decodeDirect),
)

type Submission = { text: string; route: string; at: number }
type Ownership = { submission: Option.Option<Submission>; origin: Option.Option<string> }
type Key = { name: string; shift?: boolean }

const currentSubmission = (ctx: Plugin.Context) =>
  Option.fromNullishOr(ctx.renderer.currentFocusedEditor).pipe(
    Option.map(editor => editor.plainText.trim()),
    Option.filter(text => text.length > 0),
    Option.map(text => ({ text, route: promptLocation(ctx), at: Date.now() })),
  )

// A remote prompt in the same session revokes the previous local claim.
const claimPrompt = ({ submission, origin }: Ownership, sessionID: string, text: string): Ownership =>
  submission.pipe(
    Option.filter(candidate => Date.now() - candidate.at <= 10000),
    Option.filter(({ route }) => route === "home" || route === sessionID),
    Option.filter(candidate => candidate.text === text.trim()),
    Option.match({
      onNone: () => ({ submission, origin: Option.filter(origin, id => id !== sessionID) }),
      onSome: () => ({ submission: Option.none(), origin: Option.some(sessionID) }),
    }),
  )

const eligibleRequest = (ctx: Plugin.Context, state: Ownership, sessionID: string, metadata: unknown) =>
  state.origin.pipe(
    Option.filter(id => id === sessionID && promptLocation(ctx) === id),
    Option.flatMap(id => Option.fromNullishOr(ctx.data.session.get(id))),
    Option.filter(session => Predicate.isNullish(session.parentID)),
    Option.flatMap(() => reviewMetadata(metadata)),
    Option.map(toRequest),
  )

const deliver = (ctx: Plugin.Context, sessionID: string) => (feedback: string | undefined) =>
  Option.fromNullishOr(feedback).pipe(
    Option.filter(text => text.length > 0),
    Option.match({
      onNone: () => Effect.void,
      onSome: text => Effect.tryPromise(() => ctx.client.session.prompt({ sessionID, text, delivery: "queue" })),
    }),
  )

const makeDispatcher = (ctx: Plugin.Context, block: string, scope: Scope.Scope,
  launch: typeof openReview, annotate: typeof openAnnotation) => {
  const runAnnotation = Effect.runSync(FiberHandle.makeRuntime<never>().pipe(Scope.provide(scope)))
  const runReview = Effect.runSync(FiberHandle.makeRuntime<never>().pipe(Scope.provide(scope)))
  const report = (error: unknown) => Effect.sync(() => {
    ctx.ui.toast.show({ message: `Rex: ${error}`, variant: "error" })
  })
  return (sessionID: string, cwd: string) => Match.type<Request>().pipe(Match.tagsExhaustive({
    Annotation: ({ input }) => runAnnotation(
      annotate(input, block, cwd).pipe(Effect.catch(report)), { onlyIfMissing: true },
    ),
    Review: ({ input }) => runReview(
      launch(input, block, cwd).pipe(Effect.flatMap(deliver(ctx, sessionID)), Effect.catch(report)),
      { onlyIfMissing: true },
    ),
  }))
}

const directory = (ctx: Plugin.Context, location: Plugin.Context["location"]) =>
  Option.fromNullishOr(location).pipe(
    Option.orElse(() => Option.fromNullishOr(ctx.location)),
    Option.map(current => current.directory),
    Option.getOrElse(() => ctx.data.location.default().directory),
  )

// Match a local prompt submission, not merely an open session: iOS shares the server.
export const listenForReviews = (ctx: Plugin.Context, block: string, scope: Scope.Scope,
  launch = openReview, annotate = openAnnotation) => {
  const dispatch = makeDispatcher(ctx, block, scope, launch, annotate)
  let state: Ownership = { submission: Option.none(), origin: Option.none() }
  const remember = Match.type<Key>().pipe(
    Match.when(({ name, shift }) => name === "return" && !shift, () => {
      state = { ...state, submission: currentSubmission(ctx) }
    }),
    Match.orElse(constVoid),
  )
  ctx.renderer.keyInput.prependListener("keypress", remember)
  const offPrompt = ctx.data.on("session.inbox.enqueued", ({ data }) => {
    state = Match.value(data.item).pipe(
      Match.when({ type: "user" }, ({ payload }) => claimPrompt(state, data.sessionID, payload.text)),
      Match.orElse(() => state),
    )
  })
  const offTool = ctx.data.on("session.tool.success", ({ data, location }) => {
    eligibleRequest(ctx, state, data.sessionID, data.metadata).pipe(Option.match({
      onNone: constVoid,
      onSome: request => {
        state = { ...state, origin: Option.none() }
        dispatch(data.sessionID, directory(ctx, location))(request)
      },
    }))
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
