import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import type { Plugin } from "@opencode/plugin/tui"
import { Deferred, Effect, Schema } from "effect"
import { feedback, Review } from "../../../../../scripts/rex-review.ts"
import { listenForReviews } from "../tui.ts"

test("review arguments select one target and never accept an output path", () => {
  const valid = Schema.is(Review)
  assert.ok(valid({ pr: "org/repo#42" }))
  assert.ok(valid({ from: "a", to: "b" }))
  for (const input of [{ from: "a" }, { revisions: "a", pr: "1" }, { pr: "1more" }, { mode: "publish" }]) {
    assert.equal(valid(input), false)
  }
  assert.deepEqual(Schema.decodeUnknownSync(Review)({ handoff: "../other" }), {})
})

test("only fresh local drafts return; stale, external and advisory reviews cannot authorize edits", () => {
  const now = Date.now()
  const draft = {
    id: "1", author: "user", lifecycle_state: "local_draft", created_at: new Date(now).toISOString(),
    path: "sample.ts", start_line: 1, side: "old", content: "fix the typo",
  }
  const old = { ...draft, created_at: new Date(now - 100).toISOString(), content: "earlier" }
  const thread = { ...draft, lifecycle_state: "published", content: "external" }
  const address = { mode: "address" } as const
  assert.equal(feedback(address, "slug", [old, thread], now, true), undefined)
  const result = feedback(address, "slug", [draft, old, thread], now, true)!
  assert.match(result, /^Address actionable/)
  assert.deepEqual(JSON.parse(result.split("\n").at(-1)!).comments, [draft])
  assert.match(feedback(address, "slug", [draft], now, false)!, /^Discuss only/)
  assert.match(feedback({ ...address, pr: "42" }, "slug", [draft], now, true)!, /^Discuss only/)
  assert.match(feedback(address, "slug", [{ ...draft, author: "advisor" }], now, true)!, /^Discuss only/)
})

const target = { revisions: "first::last", mode: "discuss" }
const direct = { rexReview: JSON.stringify(target) }
const review = { tool: "rex_review", status: "completed", metadata: direct }

test("only the submitting Rex TUI opens once and queues to the origin, leaving the draft alone", () =>
  checkHandoff(direct))

test("Code Mode forwards the completed review among other tool calls", () =>
  checkHandoff({ toolCalls: [{ tool: "shell", status: "completed" }, review], truncated: false }))

function checkHandoff(metadata: object) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const events = new EventEmitter()
    const keyInput = new EventEmitter()
    const editor = { plainText: "implement this" }
    const done = yield* Deferred.make<string>()
    const delivered = yield* Deferred.make<unknown>()
    let route = "first"
    const launches: unknown[] = []
    const ctx = {
      renderer: { keyInput, currentFocusedEditor: editor },
      data: {
        on(name: string, handler: () => void) {
          events.on(name, handler)
          return () => events.off(name, handler)
        },
        session: { get: () => ({}) },
      },
      location: { directory: "/test" },
      ui: { router: { current: () => ({ type: "session", sessionID: route }) } },
      client: { session: { prompt: (input: unknown) => Effect.runPromise(Deferred.succeed(delivered, input)) } },
    } as unknown as Plugin.Context
    const stop = listenForReviews(ctx, "block:test", yield* Effect.scope, input => {
      launches.push(input)
      return Deferred.await(done)
    })
    const submit = () => events.emit("session.inbox.enqueued", { data: {
      sessionID: "first", item: { type: "user", payload: { text: "implement this" } },
    } })
    const request = (metadata: object) => events.emit("session.tool.success", { data: {
      sessionID: "first", metadata,
    } })
    submit()
    request(metadata)
    yield* Effect.yieldNow
    assert.deepEqual(launches, [])
    keyInput.emit("keypress", { name: "return" })
    submit()
    request({ toolCalls: [{ ...review, tool: "other" }] })
    request({ toolCalls: [{ ...review, status: "failed" }] })
    request({ toolCalls: [review, review] })
    yield* Effect.yieldNow
    assert.deepEqual(launches, [])
    request(metadata)
    request(metadata)
    yield* Effect.yieldNow
    assert.deepEqual(launches, [target])
    route = "second"
    editor.plainText = "unsent draft"
    yield* Deferred.succeed(done, "feedback")
    assert.deepEqual(yield* Deferred.await(delivered), { sessionID: "first", text: "feedback", delivery: "queue" })
    assert.equal(editor.plainText, "unsent draft")
    stop()
  })).pipe(Effect.timeout("3 seconds")))
}
