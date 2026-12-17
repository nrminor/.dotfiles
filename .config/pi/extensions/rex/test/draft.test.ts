import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { Deferred, Effect, FiberHandle, Option } from "effect";
import { RexSdk, rexIds, type IRexSdk, type RexTerminalLayoutNode } from "rex-sdk";
import { editDraft } from "../draft.ts";

const blockId = rexIds.block("block:pi");
const sessionId = rexIds.session("session:here");
const windowId = rexIds.window("window:here");
const hostId = Option.some("local");

function fixture() {
  const block = { blockId, hostId };
  const target = { blockId: Option.some(blockId), sessionId: Option.some(sessionId), windowId: Option.some(windowId) };
  const state = { file: "", closed: false, status: "resolved", block };
  const sdk = {
    ids: rexIds,
    targets: { resolve: () => Effect.succeed({ results: [{ status: state.status, target: Option.some(target) }] }) },
    server: { status: () => Effect.succeed({ hostId }) },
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
        assert.equal(input.sessionId, sessionId);
        assert.equal(input.windowId, windowId);
        assert.equal(input.layout.options?.login, false);
        assert.deepEqual(input.layout.options.size, { columns: 126, rows: 54 });
        const args = input.layout.options.command!.join(" ");
        assert.doesNotMatch(args, /\b(spell|startinsert)\b/);
        assert.match(args, /\bnospell\b/);
        assert.equal(input.layout.options.shell, "none");
        state.file = input.layout.options.command!.at(-1)!;
        return Effect.succeed({ layerId: "layer:editor", blockIds: ["block:editor"] });
      },
      close: (input: unknown) => Effect.sync(() => {
        assert.deepEqual(input, { sessionId, layerId: "layer:editor" });
        state.closed = true;
      }),
    },
    terminals: { size: () => Effect.succeed({ columns: 84, rows: 77 }), waitForExit: (input: unknown): Effect.Effect<{ exitCode: number }, string> => {
      assert.deepEqual(input, { sessionId, blockId: "block:editor" });
      return Effect.sync(() => ({ exitCode: 0 }));
    } },
  };
  const run = (text: string) => editDraft(blockId, process.cwd(), text).pipe(
    Effect.scoped, Effect.provideService(RexSdk, sdk as unknown as IRexSdk),
  );
  return { state, sdk, run };
}

test("Pi loads the Rex editor after Pi Pretty installs its prompt editor", () => {
  const settings = new URL("../../../settings.json", import.meta.url);
  const packages: string[] = JSON.parse(readFileSync(settings, "utf8")).packages;
  const pretty = packages.findIndex((name) => name.startsWith("npm:@heyhuynhgiabuu/pi-pretty@"));
  const editor = packages.indexOf("~/.dotfiles/.config/pi/extensions/rex/editor.ts");
  assert.ok(editor > pretty, "Auto-discovered editors load too early and Pi Pretty replaces them");
});

// Keep the async bridge at node:test's boundary.
function check(name: string, program: Effect.Effect<void, unknown>) {
  test(name, () => Effect.runPromise(program));
}

check("round-trips the draft through a private Markdown file and removes it", Effect.gen(function* () {
  const { state, sdk, run } = fixture();
  const wait = sdk.terminals.waitForExit;
  sdk.terminals.waitForExit = (input) => {
    assert.match(state.file, /prompt\.md$/);
    assert.equal(statSync(dirname(state.file)).mode & 0o077, 0);
    assert.equal(readFileSync(state.file, "utf8"), "one\ntwo\n");
    writeFileSync(state.file, "edited ✓\n\n");
    return wait(input);
  };
  assert.equal(yield* run("one\ntwo"), "edited ✓\n");
  assert.equal(existsSync(dirname(state.file)), false);
}));

check("an unchanged file preserves the original trailing newline", Effect.gen(function* () {
  const { run } = fixture();
  assert.equal(yield* run("draft\n"), "draft\n");
}));

check("stale blocks and different execution hosts request native fallback without creating a layer", Effect.gen(function* () {
  const { state, run } = fixture();
  state.status = "not_found";
  assert.equal(yield* run("draft"), undefined);
  state.status = "resolved";
  state.block.hostId = Option.some("other");
  assert.equal(yield* run("draft"), undefined);
  assert.equal(state.file, "");
}));

check("a failed editor never returns the draft as a successful edit", Effect.gen(function* () {
  const { state, sdk, run } = fixture();
  sdk.terminals.waitForExit = () => Effect.succeed({ exitCode: 7 });
  const error = yield* Effect.flip(run("draft"));
  assert.match(String(error), /code 7/);
  assert.equal(existsSync(dirname(state.file)), false);
}));

check("shutdown interrupts a pending edit and releases both resources", Effect.gen(function* () {
  const { state, sdk, run } = fixture();
  const waiting = yield* Deferred.make<void>();
  sdk.terminals.waitForExit = () => Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never);
  yield* Effect.scoped(Effect.gen(function* () {
    const start = yield* FiberHandle.makeRuntime<never>();
    start(run("draft"), { onlyIfMissing: true });
    yield* Deferred.await(waiting);
  }));
  assert.equal(state.closed, true);
  assert.equal(existsSync(dirname(state.file)), false);
}));

check("a failed wait cleans up the owned layer and temporary directory", Effect.gen(function* () {
  const { state, sdk, run } = fixture();
  sdk.terminals.waitForExit = () => Effect.fail("disconnected");
  assert.equal(yield* Effect.flip(run("draft")), "disconnected");
  assert.equal(state.closed, true);
  assert.equal(existsSync(dirname(state.file)), false);
}));
