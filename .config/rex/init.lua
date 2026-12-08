-- Keep Rex's native shortcuts, with Herdr-style navigation on Cmd+B.
for key, direction in pairs({ h = "left", j = "down", k = "up", l = "right" }) do
  rex.bind("cmd+b>" .. key, "pane.focus", { direction = direction })
  rex.bind("cmd+b>shift+" .. key, "pane.move", { direction = direction })
  rex.bind("resize/" .. key, "pane.resize", { direction = direction, amount = 5 })
  rex.bind("resize/shift+" .. key, "pane.resize", { direction = direction, amount = 15 })
end
rex.mode("resize", { exclusive = true })
rex.bind("cmd+b>r", "client.mode.enter", { name = "resize" })
rex.bind("resize/=", "pane.balance")
rex.bind("resize/esc", "client.mode.exit")
rex.bind("resize/enter", "client.mode.exit")
rex.bind("cmd+b>v", "pane.split", { direction = "right" })
rex.bind("cmd+b>-", "pane.split", { direction = "down" })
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

local function focused_block(ctx)
  if ctx.block_id then
    return ctx.block_id
  end
  local view = assert(rex.session.view({}))
  for _, window in ipairs(view.windows or {}) do
    if window.window_id == view.active_window_id then
      return assert(window.focused_block_id, "No focused terminal")
    end
  end
  error("No focused terminal", 0)
end

local function focused_cwd(ctx)
  local block_id = focused_block(ctx)
  local process = assert(rex.block.call("com.superlogical.terminal", "process", {
    block_id = block_id,
  }))
  local cwd = process.foreground and process.foreground.cwd
  assert(cwd and cwd ~= "", "Focused terminal's working directory is unavailable")
  return cwd
end

-- Local-server actions use the same Nushell startup as ordinary terminals.
-- A floating utility is a new Rex layer, not a toggle of an existing popup.
local shell = os.getenv("HOME") .. "/.local/bin/nu-login"
for _, entry in ipairs({
  { "btop", "cmd+b>alt+b", 0.8 },
  { "yazi", "cmd+b>alt+y", 0.8 },
  { "tuicr", "cmd+b>cmd+r", 0.9, "tuicr -w" },
  { "opencode", "cmd+b>alt+o" },
  { "pi", "cmd+b>alt+p" },
}) do
  local program, key, size = entry[1], entry[2], entry[3]
  rex.action({
    name = "open_" .. program,
    title = "Open " .. program,
    run = function(ctx)
      local layout = rex.layout.block({
        flavor = "com.superlogical.terminal.shell",
        options = {
          cwd = focused_cwd(ctx),
          shell = "none",
          command = { shell, "--interactive", "-c", entry[4] or program },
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
            shell, "--interactive", "-c", scrollback_command,
          },
        },
      }),
    }))
  end,
})
rex.bind("cmd+b>cmd+o", "open_scrollback_in_nvim")
rex.bind("cmd+o", "open_scrollback_in_nvim")
