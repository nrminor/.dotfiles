local function active_window()
  local view = assert(rex.session.view({}))
  for _, window in ipairs(view.windows or {}) do
    if window.window_id == view.active_window_id then return window end
  end
  error("No active window", 0)
end

local function focused_block(ctx)
  return ctx.block_id or assert(active_window().focused_block_id, "No focused terminal")
end

local function focused_layer(ctx)
  local window = active_window()
  local id = ctx.block_id or window.focused_block_id
  for _, layer in ipairs(window.layers) do
    for _, block in ipairs(layer.blocks) do
      if block.block_id == id then return layer end
    end
  end
  error("No focused pane", 0)
end

-- Resize from the bottom-right corner, keeping the top-left fixed.
local function adjust_bounds(bounds, mode, direction, step)
  local axes = { left = 1, right = 1, up = 2, down = 2 }
  local axis = assert(axes[direction], "Expected left, right, up or down")
  local position, size = bounds[axis], bounds[axis + 2]
  local delta = (direction == "left" or direction == "up") and -step or step
  if mode == "resize" then
    local minimum = math.min(size, 0.1)
    bounds[axis + 2] = math.max(minimum, math.min(1 - position, size + delta))
  else
    bounds[axis] = math.max(0, math.min(position + delta, 1 - size))
  end
  return bounds
end

local function pane_mode(mode, key, title)
  local action = mode .. "_pane"
  local schema = { direction = "string" }
  if mode == "resize" then schema.amount = "number?" end
  rex.action({
    name = action,
    title = title,
    repeats = true,
    args = schema,
    run = function(ctx, args)
      local layer = focused_layer(ctx)
      if layer.kind == "tiled" then
        rex.client.queue("pane." .. mode, args)
        return
      end
      local step = (args.amount or 5) / 100
      return assert(rex.session.resize_layer({
        layer_id = layer.layer_id,
        bounds = adjust_bounds(layer.bounds, mode, args.direction, step),
      }))
    end,
  })
  rex.mode(mode, { exclusive = true })
  rex.bind("cmd+b>" .. key, "client.mode.enter", { name = mode })
  rex.bind(mode .. "/esc", "client.mode.exit")
  rex.bind(mode .. "/enter", "client.mode.exit")
end

-- Keep Rex's native shortcuts, with Herdr-style navigation on Cmd+B.
pane_mode("move", "m", "Move Focused Pane")
pane_mode("resize", "r", "Resize Focused Pane")
for key, direction in pairs({ h = "left", j = "down", k = "up", l = "right" }) do
  rex.bind("cmd+b>" .. key, "pane.focus", { direction = direction })
  rex.bind("cmd+b>shift+" .. key, "move_pane", { direction = direction })
  rex.bind("move/" .. key, "move_pane", { direction = direction })
  rex.bind("resize/" .. key, "resize_pane", { direction = direction, amount = 5 })
  rex.bind("resize/" .. direction, "resize_pane", { direction = direction, amount = 5 })
  rex.bind("resize/shift+" .. key, "resize_pane", { direction = direction, amount = 15 })
end
rex.bind("resize/r", "client.mode.exit")
rex.bind("resize/=", "pane.balance")
rex.bind("cmd+b>v", "pane.split", { direction = "right" })
rex.bind("cmd+b>-", "pane.split", { direction = "down" })
rex.bind("cmd+b>f", "pane.new_floating")
rex.bind("cmd+b>z", "pane.zoom")
rex.bind("cmd+b>=", "pane.balance")
rex.bind("cmd+b>x", "pane.close")
rex.bind("cmd+b>c", "client.tab.new")
rex.bind("cmd+b>n", "client.tab.next")
rex.bind("cmd+b>p", "client.tab.previous")
rex.bind("cmd+b>shift+t", "client.tab.rename")
rex.bind("cmd+b>shift+x", "client.tab.close")
rex.bind("cmd+b>o", "session.previous")
rex.bind("cmd+b>i", "session.next")
rex.bind("cmd+b>w", "session.switch")
rex.bind("cmd+b>a", "pane.view_activity")
rex.bind("cmd+a", "pane.view_activity")
rex.bind("cmd+b>shift+n", "session.new")
rex.bind("cmd+b>b", "client.sidebar.toggle")
rex.bind("cmd+s", "client.sidebar.toggle")
rex.bind("cmd+b>s", "client.settings")
rex.bind("cmd+b>shift+r", "client.config.reload")
for i = 1, 9 do
  rex.bind("cmd+b>" .. i, "client.tab.goto", { index = i })
end

local function focused_process(ctx)
  local block_id = focused_block(ctx)
  local process = assert(rex.block.call("com.superlogical.terminal", "process", {
    block_id = block_id,
  }))
  return assert(process.foreground, "No foreground process in the focused terminal")
end

local function focused_cwd(ctx)
  local cwd = focused_process(ctx).cwd
  assert(cwd and cwd ~= "", "Focused terminal's working directory is unavailable")
  return cwd
end

-- Resolve HOME on the terminal host, not the machine loading this config.
local nu_login = 'exec "$HOME/.local/bin/nu-login" --interactive -c "$1"'

-- Rex starts actions with a minimal PATH. Resolve both CLIs on the host and
-- return annotations to the originating prompt without submitting it.
rex.action({
  name = "annotate_reply",
  title = "Annotate agent reply",
  args = { newest = "boolean?" },
  run = function(ctx, args)
    assert(ctx.block_id and ctx.session_id, "Annotate from an agent pane")
    local argv = {
      "/bin/sh", "-c", 'PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH" exec plannotator-tui "$@"',
      "rex-annotate", "rex", "last", "--placement", "popup", "--paste",
      "--block", ctx.block_id, "--session", ctx.session_id,
    }
    if args and args.newest then argv[#argv + 1] = "--newest" end
    local result, err = rex.exec(argv, { timeout = 20 })
    assert(result, err)
    assert(result.ok, result.stderr)
  end,
})
rex.bind("cmd+b>cmd+a", "annotate_reply", { newest = true })
rex.bind("cmd+b>shift+a", "annotate_reply")

-- Resolve the reply against the original agent, not the new layer's shell.
local view_reply = [=[
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"
reply=$(mktemp) || exit 1
trap 'rm -f "$reply"' EXIT
if ! plannotator-tui last --host "$1" --pid "$2" --newest --print > "$reply" || [ ! -s "$reply" ]; then
  printf 'No reply found. Press Enter to close.\n' >&2
  read -r _
  exit 1
fi
nvim -n -i NONE --cmd 'set nomodeline' -c 'setlocal buftype=nofile filetype=markdown nomodified' - < "$reply"
]=]
rex.action({
  name = "open_reply_in_nvim",
  title = "Open latest agent reply in Neovim",
  run = function(ctx)
    local process = focused_process(ctx)
    local host = (process.argv0 or ""):match("[^/]+$")
    if host ~= "pi" and host ~= "opencode" then host = process.name end
    assert(host == "pi" or host == "opencode", "Open a reply from a Pi or OpenCode pane")
    assert(process.pid and process.cwd and process.cwd ~= "", "Agent PID or working directory unavailable")
    return assert(rex.session.new_layer({
      bounds = { 0.05, 0.05, 0.9, 0.9 }, focus = true,
      layout = rex.layout.block({
        flavor = "com.superlogical.terminal.shell",
        options = {
          cwd = process.cwd, shell = "none",
          command = { "/bin/sh", "-c", view_reply, "rex-reply", host, tostring(process.pid) },
        },
      }),
    }))
  end,
})
rex.bind("cmd+b>cmd+o", "open_reply_in_nvim")

-- Keep revision expressions out of both shell and Nushell source.
local review_args = {
  revisions = "string?", from = "string?", to = "string?", pr = "string?",
  cwd = "string?", handoff = "string?",
}
local review_delta = [=[
let diff = (^jj diff --git --color never --from $env.REX_REVIEW_FROM --to $env.REX_REVIEW_TO | complete)
if $diff.exit_code != 0 { error make {msg: $diff.stderr} }
if ($diff.stdout | is-empty) { error make {msg: "No changes to review"} }
$diff.stdout | ]=]

local function review_command(args)
  for key, value in pairs(args) do
    assert(value:match("%S"), key .. " must not be blank")
  end
  local env = { "/usr/bin/env" }
  local prefix, target = "", "-w"
  if args.pr then
    assert(not (args.from or args.to or args.revisions), "Use pr alone")
    table.insert(env, "REX_REVIEW_PR=" .. args.pr)
    target = "pr $env.REX_REVIEW_PR"
  elseif args.revisions then
    assert(not (args.from or args.to), "Use revisions or from/to, not both")
    table.insert(env, "REX_REVIEW_REVISIONS=" .. args.revisions)
    target = "-r $env.REX_REVIEW_REVISIONS"
  elseif args.from or args.to then
    assert(args.from and args.to, "A review delta needs both from and to")
    table.insert(env, "REX_REVIEW_FROM=" .. args.from)
    table.insert(env, "REX_REVIEW_TO=" .. args.to)
    prefix, target = review_delta, "--stdin"
  end

  local tuicr = prefix .. "tuicr --appearance (theme mode)"
  local program = tuicr .. " " .. target
  if args.handoff then
    -- Only an attached TUI creates this private directory. Never accept an output path.
    assert(#args.handoff == 32 and args.handoff:match("^%x+$"), "Invalid handoff ID")
    table.insert(env, "REX_HANDOFF=" .. args.handoff)
    program = "let dir = ($env.HOME | path join .local state dotfiles reviews $env.REX_HANDOFF); "
      .. tuicr .. " --stdout " .. target
      .. " o> ($dir | path join export) e> ($dir | path join markers)"
  end
  for _, value in ipairs({ "/bin/sh", "-c", nu_login, "rex-review", program }) do
    table.insert(env, value)
  end
  return env
end

-- A floating utility is a new Rex layer, not a toggle of an existing popup.
for _, entry in ipairs({
  { "btop", "cmd+b>alt+b", 0.8 },
  { "yazi", "cmd+b>alt+y", 0.8 },
  { "tuicr", "cmd+b>cmd+r", 0.9 },
  { "opencode", "cmd+b>alt+o" },
  { "pi", "cmd+b>alt+p" },
}) do
  local program, key, size = entry[1], entry[2], entry[3]
  rex.action({
    name = "open_" .. program,
    title = "Open " .. program,
    args = program == "tuicr" and review_args or nil,
    run = function(ctx, args)
      local command = { "/bin/sh", "-c", nu_login, "rex-utility", program }
      local cwd
      if program == "tuicr" then
        command = review_command(args or {})
        cwd = args and args.cwd
      end
      local layout = rex.layout.block({
        flavor = "com.superlogical.terminal.shell",
        options = {
          cwd = cwd or focused_cwd(ctx),
          shell = "none",
          command = command,
        },
      })
      if size then
        local inset = (1 - size) / 2
        return assert(rex.session.new_layer({
          bounds = { inset, inset, size, size }, focus = true, layout = layout,
        }))
      end
      return assert(rex.session.new_window({ window_label = program, layout = layout }))
    end,
  })
  rex.bind(key, "open_" .. program)
end

local scrollback_viewer = [=[
vim.opt.termguicolors = true
vim.bo.undolevels = -1
local ok, err = pcall(function()
  require("nrm.rex_scrollback").highlight(vim.api.nvim_get_current_buf())
end)
if not ok then
  io.stderr:write("Rex scrollback: " .. tostring(err) .. "\n")
  vim.cmd("cquit")
end
vim.cmd("setlocal buftype=nofile bufhidden=wipe nomodifiable readonly signcolumn=no nonumber norelativenumber")
vim.keymap.set("n", "q", "<Cmd>qa!<CR>", { buffer = true })
vim.keymap.set("x", "<CR>", '"+y<Cmd>qa!<CR>', { buffer = true })
vim.cmd("normal! Gzb")
]=]

-- Pass the source and viewer setup as data, not as interpolated shell code.
local scrollback_command = [=[
^/bin/sh -c r#'
fail() {
  printf "\nRex scrollback: %s\nPress Enter to close.\n" "$1" >&2
  read -r _
  exit 1
}

snapshot=$(mktemp "${TMPDIR:-/tmp}/rex-scrollback.XXXXXX") || fail "could not create a snapshot"
trap 'rm -f -- "$snapshot"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

session=$1 block=$2 unwrap=$3 viewer=$4
set -- -s "$session" -b "$block" --trim --format=vt
if [ "$unwrap" = true ]; then
  set -- "$@" --unwrap
fi
rex capture "$@" > "$snapshot" || fail "capture failed"
nvim -u NONE -n -i NONE --cmd 'set nomodeline fileformats=unix' -c "lua $viewer" -- "$snapshot" || fail "Neovim exited with an error"
'# rex-scrollback $env.REX_SCROLLBACK_SESSION $env.REX_SCROLLBACK_BLOCK $env.REX_SCROLLBACK_UNWRAP $env.REX_SCROLLBACK_VIEWER
]=]

rex.action({
  name = "open_scrollback_in_nvim",
  title = "Open Scrollback in Neovim",
  description = "Search and copy a read-only snapshot of the focused terminal's scrollback",
  category = "Workflows",
  keywords = "terminal scrollback buffer nvim neovim search copy",
  args = { unwrap = "boolean?" },
  run = function(ctx, args)
    local session_id = assert(ctx.session_id, "No active session")
    local block_id = focused_block(ctx)
    local unwrap = not args or args.unwrap ~= false
    return assert(rex.session.new_layer({
      bounds = { 0.05, 0.05, 0.9, 0.9 },
      focus = true,
      layout = rex.layout.block({
        flavor = "com.superlogical.terminal.shell",
        label = "Scrollback",
        options = {
          shell = "none",
          command = {
            "/usr/bin/env",
            "REX_SCROLLBACK_SESSION=" .. session_id,
            "REX_SCROLLBACK_BLOCK=" .. block_id,
            "REX_SCROLLBACK_UNWRAP=" .. tostring(unwrap),
            "REX_SCROLLBACK_VIEWER=" .. scrollback_viewer,
            "/bin/sh", "-c", nu_login, "rex-viewer", scrollback_command,
          },
        },
      }),
    }))
  end,
})
rex.bind("cmd+o", "open_scrollback_in_nvim")
