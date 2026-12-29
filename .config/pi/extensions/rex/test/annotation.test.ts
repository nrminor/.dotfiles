import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import rexEditor from "../editor.ts";

test("Pi requests only draft annotations in its own running terminal", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-annotation-"));
  const env = process.env;
  t.after(() => {
    process.env = env;
    rmSync(cwd, { recursive: true, force: true });
  });
  process.env = { ...env, PATH: cwd, REX_BLOCK: "block:origin", REX_SERVER: "unix:///test" };
  writeFileSync(join(cwd, "rex"), `#!/bin/sh\nprintf '%s\\n' "$@" > args\n`, { mode: 0o700 });

  const ctx = { cwd, mode: "tui", ui: { getEditorComponent() {}, setEditorComponent() {} } };
  type Execute = (id: string, input: object, signal: undefined, update: undefined, context: typeof ctx) => Promise<unknown>;
  let execute: Execute | undefined;
  const hooks = new Map<string, (event: object, context: typeof ctx) => unknown>();
  rexEditor({
    registerTool(tool: { name: string; execute: Execute }) {
      if (tool.name === "rex_annotate") execute = tool.execute;
    },
    on: hooks.set.bind(hooks),
  } as unknown as ExtensionAPI);
  assert.ok(execute);
  const start = hooks.get("session_start");
  const shutdown = hooks.get("session_shutdown");
  assert.ok(start);
  assert.ok(shutdown);
  await start({}, ctx);
  await assert.rejects(execute("id", { reply: "latest" }, undefined, undefined, { ...ctx, mode: "rpc" }));
  await assert.rejects(execute("id", { reply: "unknown" }, undefined, undefined, ctx));
  for (const [reply, newest] of [["latest", true], ["pick", false]] as const) {
    await execute("id", { reply, block: "block:other" }, undefined, undefined, ctx);
    assert.deepEqual(readFileSync(join(cwd, "args"), "utf8").trim().split("\n"), [
      "--autostart=false", "do", "-s", "block:origin", "-b", "block:origin", "annotate_reply", `newest=${newest}`,
    ]);
  }
  await shutdown({}, ctx);
  await assert.rejects(execute("id", { reply: "latest" }, undefined, undefined, ctx));
});
