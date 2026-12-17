import assert from "node:assert/strict"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import test from "node:test"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import type { Plugin } from "@opencode/plugin/tui"
import { Effect, Option } from "effect"
import { RexSdk, rexIds, type IRexSdk, type RexTerminalLayoutNode } from "rex-sdk"
import { promptEdit } from "../tui.ts"

const blockId = rexIds.block("block:origin")
const sessionId = rexIds.session("session:origin")
const windowId = rexIds.window("window:origin")

function fixture() {
  const state = {
    route: "first", marks: [] as unknown[], commands: ["prompt.editor"],
    updates: [] as string[], dispatched: [] as string[], warnings: [] as string[],
    file: "", exitCode: 0, closed: false,
  }
  const editor = {
    plainText: "original\nsecond line",
    extmarks: { getAll: () => state.marks },
    replaceText: (text: string) => state.updates.push(text),
    gotoBufferEnd: () => {},
  }
  const ctx = {
    location: { directory: process.cwd() },
    renderer: { currentFocusedEditor: editor },
    keymap: {
      commands: () => state.commands.map((id) => ({ id })),
      dispatch: (id: string) => state.dispatched.push(id),
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID: state.route }) },
      toast: { show: ({ message }: { message: string }) => state.warnings.push(message) },
    },
  } as unknown as Plugin.Context

  const target = { blockId: Option.some(blockId), sessionId: Option.some(sessionId), windowId: Option.some(windowId) }
  const block = { blockId, hostId: Option.some("local") }
  const sdk = {
    ids: rexIds,
    targets: { resolve: () => Effect.succeed({ results: [{ status: "resolved", target: Option.some(target) }] }) },
    server: { status: () => Effect.succeed({ hostId: Option.some("local") }) },
    sessions: { view: () => Effect.succeed({ windows: [{
      windowId, zoomedBlockId: Option.none(),
      layers: [{ blocks: [block], layout: Option.some({
        blockId: Option.none(), split: Option.some({
          before: { blockId: Option.none(), split: Option.none() },
          after: { blockId: Option.some(blockId), rect: [0.6, 0, 0.4, 1] },
        }),
      }) }],
    }] }) },
    layers: {
      create: (input: { sessionId: string; windowId: string; layout: RexTerminalLayoutNode }) => {
        assert.equal(input.sessionId, sessionId)
        assert.equal(input.windowId, windowId)
        assert.equal(input.layout.options?.login, false)
        assert.deepEqual(input.layout.options.size, { columns: 126, rows: 54 })
        const args = input.layout.options.command!.join(" ")
        assert.doesNotMatch(args, /\b(spell|startinsert)\b/)
        assert.match(args, /\bnospell\b/)
        state.file = input.layout.options.command!.at(-1)!
        return Effect.succeed({ blockIds: ["block:editor"], layerId: "layer:editor" })
      },
      close: (input: unknown) => Effect.sync(() => {
        assert.deepEqual(input, { sessionId, layerId: "layer:editor" })
        state.closed = true
      }),
    },
    terminals: { size: () => Effect.succeed({ columns: 84, rows: 77 }), waitForExit: (input: unknown): Effect.Effect<{ exitCode: number }, string> => Effect.sync(() => {
      assert.deepEqual(input, { sessionId, blockId: "block:editor" })
      assert.equal(statSync(dirname(state.file)).mode & 0o077, 0)
      assert.equal(readFileSync(state.file, "utf8"), "original\nsecond line\n")
      writeFileSync(state.file, "edited ✓\n\n")
      return { exitCode: state.exitCode }
    }) },
  }
  const prepare = () => promptEdit(ctx, blockId)?.pipe(
    Effect.scoped, Effect.provideService(RexSdk, sdk as unknown as IRexSdk), Effect.provide(NodeFileSystem.layer),
  )
  return { editor, state, block, prepare, terminals: sdk.terminals }
}

test("structured attachments, folded pastes and non-prompt inputs defer synchronously", () => {
  const { state, prepare } = fixture()
  for (const data of [{ file: {} }, { pasted: "expanded" }, { image: {} }]) {
    state.marks = [{ virtual: true, data }]
    assert.equal(prepare(), undefined)
  }
  state.marks = []
  state.commands = []
  assert.equal(prepare(), undefined)
})

function check(name: string, program: Effect.Effect<void, unknown>) {
  test(name, () => Effect.runPromise(program))
}

check("an edit replaces text once, with trailing newline and no leftover files", Effect.gen(function* () {
  const { state, prepare } = fixture()
  yield* prepare()!
  assert.deepEqual(state.updates, ["edited ✓\n"])
  assert.equal(existsSync(dirname(state.file)), false)
}))

check("never apply a stale edit to a changed prompt or another session", Effect.gen(function* () {
  const { editor, state, prepare } = fixture()
  const edit = prepare()!
  editor.plainText = "newer text"
  yield* edit
  editor.plainText = "original\nsecond line"
  state.route = "second"
  yield* edit
  assert.equal(state.warnings.length, 2)
  assert.deepEqual(state.updates, [])
}))

check("a different execution host uses native editing without creating a file", Effect.gen(function* () {
  const { block, state, prepare } = fixture()
  block.hostId = Option.some("remote")
  yield* prepare()!
  assert.deepEqual(state.dispatched, ["prompt.editor"])
  assert.equal(state.file, "")
}))

check("nonzero exit discards the file even if Neovim wrote changes", Effect.gen(function* () {
  const { state, prepare } = fixture()
  state.exitCode = 7
  const error = yield* Effect.flip(prepare()!)
  assert.match(String(error), /code 7/)
  assert.deepEqual(state.updates, [])
  assert.equal(existsSync(dirname(state.file)), false)
}))

check("a lost terminal closes only the owned layer and cleans up the draft", Effect.gen(function* () {
  const { state, prepare, terminals } = fixture()
  terminals.waitForExit = () => Effect.fail("disconnected")
  assert.equal(yield* Effect.flip(prepare()!), "disconnected")
  assert.equal(state.closed, true)
  assert.equal(existsSync(dirname(state.file)), false)
  assert.deepEqual(state.updates, [])
}))
