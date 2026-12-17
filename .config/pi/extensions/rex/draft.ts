import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { Effect, Exit, Option } from "effect";
import { RexSdk, rexLayout } from "rex-sdk";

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
  const { blocks } = yield* rex.sessions.listBlocks({ sessionId });
  const origin = blocks.find((item) => item.blockId === blockId);
  if (!origin || Option.isNone(origin.windowId) || Option.isNone(status.hostId)) return;
  if (!Option.contains(origin.hostId, status.hostId.value)) return;
  return { sessionId, windowId: origin.windowId.value };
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
    pathPrepend: process.env.PATH?.split(delimiter).filter(isAbsolute),
    command: [
      "nvim", "-n", "-i", "NONE",
      "--cmd", "set nomodeline nobackup nowritebackup",
      "-c", "setlocal noundofile noswapfile wrap linebreak spell nonumber norelativenumber",
      ...(text ? [] : ["-c", "startinsert"]),
      "--", file,
    ],
  });
  const { sessionId } = origin;
  // Normal terminal exit removes its layer. On shutdown or a failed wait, close only ours.
  const exit = yield* Effect.acquireUseRelease(
    rex.layers.create({ ...origin, layout, bounds: [0.1, 0.15, 0.8, 0.7], focus: true }),
    ({ blockIds }) => rex.terminals.waitForExit({ sessionId, blockId: blockIds[0] }),
    ({ layerId }, result) => Exit.isSuccess(result)
      ? Effect.void
      : rex.layers.close({ sessionId, layerId }).pipe(Effect.ignore),
  );
  if (exit.exitCode !== 0) return yield* Effect.fail(new Error(`Neovim exited with code ${exit.exitCode}`));
  return yield* Effect.try(() => readFileSync(file, "utf8").replace(/\n$/, ""));
});
