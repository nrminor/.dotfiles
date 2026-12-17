import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { Effect, Exit, Option } from "effect";
import { RexSdk, rexLayout, type ViewLayoutNode } from "rex-sdk";

const bounds = [0.2, 0.15, 0.6, 0.7] as const;

function blockRect(node: ViewLayoutNode, blockId: string): readonly number[] | undefined {
  if (Option.contains(node.blockId, blockId)) return node.rect;
  if (Option.isNone(node.split)) return;
  const { before, after } = node.split.value;
  return blockRect(before, blockId) ?? blockRect(after, blockId);
}

// A stale REX_BLOCK must never redirect an edit into the currently focused window.
const resolveOrigin = Effect.fn("RexEditor.resolveOrigin")(function* (block: string) {
  const rex = yield* RexSdk;
  const blockId = rex.ids.block(block);
  const { results } = yield* rex.targets.resolve({ kinds: ["block"], queries: [block], context: { blockId } });
  const match = results[0];
  if (match?.status !== "resolved" || Option.isNone(match.target)) return;

  const target = match.target.value;
  if (!Option.contains(target.blockId, blockId) || Option.isNone(target.sessionId)) return;
  const sessionId = target.sessionId.value;
  const status = yield* rex.server.status();
  const { windows } = yield* rex.sessions.view({ sessionId });
  const window = windows.find((item) => Option.contains(target.windowId, item.windowId));
  const layer = window?.layers.find((item) => item.blocks.some((b) => b.blockId === blockId));
  const origin = layer?.blocks.find((item) => item.blockId === blockId);
  if (!window || !layer || !origin || Option.isNone(status.hostId)) return;
  if (!Option.contains(origin.hostId, status.hostId.value)) return;

  // Rex otherwise starts at 80x24. Bounds refer to the whole window, not the caller's split.
  const rect = Option.isSome(layer.layout) && blockRect(layer.layout.value, blockId);
  const zoomed = Option.contains(window.zoomedBlockId, blockId);
  const { columns, rows } = yield* rex.terminals.size({ sessionId, blockId });
  const size = {
    columns: Math.max(1, Math.round(columns * bounds[2] / (rect && !zoomed ? rect[2] : 1))),
    rows: Math.max(1, Math.round(rows * bounds[3] / (rect && !zoomed ? rect[3] : 1))),
  };
  return { sessionId, windowId: window.windowId, size };
});

const draftDirectory = Effect.acquireRelease(
  Effect.try(() => mkdtempSync(join(tmpdir(), "pi-rex-"))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
);

export const editDraft = Effect.fn("RexEditor.editDraft")(function* (block: string, cwd: string, text: string) {
  const origin = yield* resolveOrigin(block).pipe(Effect.catch(() => Effect.succeed(undefined)));
  if (!origin) return undefined;

  const rex = yield* RexSdk;
  const file = join(yield* draftDirectory, "prompt.md");
  yield* Effect.try(() => writeFileSync(file, text + "\n", { mode: 0o600 }));
  const layout = rexLayout.terminal({
    label: "Pi prompt", shell: "none", login: false, cwd,
    size: origin.size,
    pathPrepend: process.env.PATH?.split(delimiter).filter(isAbsolute),
    command: [
      "nvim", "-n", "-i", "NONE",
      "--cmd", "set nomodeline nobackup nowritebackup",
      "-c", "setlocal noundofile noswapfile wrap linebreak nospell nonumber norelativenumber",
      "--", file,
    ],
  });
  const { sessionId } = origin;
  // Normal terminal exit removes its layer. On shutdown or a failed wait, close only ours.
  const exit = yield* Effect.acquireUseRelease(
    rex.layers.create({ sessionId, windowId: origin.windowId, layout, bounds, focus: true }),
    ({ blockIds }) => rex.terminals.waitForExit({ sessionId, blockId: blockIds[0] }),
    ({ layerId }, result) => Exit.isSuccess(result)
      ? Effect.void
      : rex.layers.close({ sessionId, layerId }).pipe(Effect.ignore),
  );
  if (exit.exitCode !== 0) return yield* Effect.fail(new Error(`Neovim exited with code ${exit.exitCode}`));
  return yield* Effect.try(() => readFileSync(file, "utf8").replace(/\n$/, ""));
});
