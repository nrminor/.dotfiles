local actions, bindings, modes = {}, {}, {}
local floating = {
  kind = "floating", layer_id = "popup", bounds = { 0.1, 0.1, 0.8, 0.8 },
  blocks = { { block_id = "first" }, { block_id = "second" } },
}
local window = {
  window_id = "active", focused_block_id = "second",
  layers = { { kind = "tiled", blocks = { { block_id = "tile" } } }, floating },
}
local queued
rex = {
  action = function(action) actions[action.name] = action end,
  bind = function(key, name, args) bindings[key] = { name = name, args = args } end,
  mode = function(name, opts) modes[name] = opts end,
  client = { queue = function(name, args) queued = { name, args } end },
  session = {
    view = function() return { active_window_id = "active", windows = { window } } end,
    resize_layer = function(request)
      assert(request.layer_id == "popup")
      floating.bounds = request.bounds
      return {}
    end,
  },
}
local home = vim.env.HOME
vim.env.HOME = "/nonexistent/rex-client"
dofile(arg[1] .. "/.config/rex/init.lua")
vim.env.HOME = home

-- The terminal host can have a different home from the config loader.
local host = vim.fn.tempname() .. " remote home"
local launcher = host .. "/.local/bin/nu-login"
vim.fn.mkdir(vim.fs.dirname(launcher), "p")
vim.fn.writefile({ "#!/bin/sh", [[printf '%s\n' "$@"]] }, launcher)
vim.fn.setfperm(launcher, "rwx------")
local options
local foreground = { cwd = host }
rex.block = { call = function() return { foreground = foreground } end }
rex.layout = { block = function(spec) return spec end }
rex.session.new_layer = function(layer)
  options = layer.layout.options
  return {}
end
local ctx = { block_id = "first", session_id = "test" }
local annotator = host .. "/.local/share/mise/shims/plannotator-tui"
vim.fn.mkdir(vim.fs.dirname(annotator), "p")
vim.fn.writefile(vim.fn.readfile(launcher), annotator)
vim.fn.setfperm(annotator, "rwx------")
local annotation
rex.exec = function(argv)
  local result = vim.system(argv, { env = { HOME = host, PATH = "/bin" } }):wait()
  annotation = vim.fn.split(result.stdout, "\n")
  return { ok = result.code == 0, stderr = result.stderr }
end
for _, key in ipairs({ "cmd+a", "shift+a" }) do
  local binding = bindings["cmd+b>" .. key]
  actions[binding.name].run(ctx, binding.args)
  local expected = { "rex", "last", "--placement", "popup", "--paste", "--block", "first", "--session", "test" }
  if key == "cmd+a" then expected[#expected + 1] = "--newest" end
  assert(vim.deep_equal(annotation, expected))
end
print("PASS Rex annotates newest or selected replies as drafts in the originating pane")

local function launch(key, args)
  options = nil
  actions[bindings[key].name].run(ctx, args)
  local result = vim.system(options.command, { env = { HOME = host } }):wait()
  assert(result.code == 0, result.stderr)
  return result.stdout
end
local ok, err = pcall(function()
  assert(vim.startswith(launch("cmd+o"), "--interactive\n-c\n^/bin/sh -c "))

  local reply_key = "cmd+b>cmd+o"
  assert(not pcall(launch, reply_key) and not options)
  local editor = host .. "/.local/bin/nvim"
  vim.fn.writefile({ "#!/bin/sh", [[exec "$REAL_NVIM" --headless -u NONE "$@" \]],
    [[  -c 'lua if vim.bo.buftype == "nofile" and vim.bo.filetype == "markdown" and not vim.bo.modified and not vim.bo.modeline then io.write(table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), "\n")) end' -c 'quit!']] }, editor)
  vim.fn.setfperm(editor, "rwx------")
  vim.env.REAL_NVIM = vim.v.progpath
  for _, agent in ipairs({ "pi", "opencode" }) do
    foreground = { cwd = host, pid = 123, name = agent == "pi" and "node" or agent, argv0 = "/bin/" .. agent }
    vim.fn.writefile({ "#!/bin/sh",
      [[test "$*" = 'last --host ]] .. agent .. [[ --pid 123 --newest --print' || exit 1]],
      [[printf '%s\n' '# Reply' '`$HOME`']] }, annotator)
    assert(launch(reply_key) == "# Reply\n`$HOME`")
    assert(options.cwd == host)
  end
  print("PASS Rex opens Pi and OpenCode replies as Markdown in Neovim")

  local key = "cmd+b>cmd+r"
  for _, args in ipairs({ { from = "A" }, { to = "B" }, { revisions = " " },
      { pr = "42", revisions = "A" }, { handoff = "../wrong" }, { revisions = "A", from = "A", to = "B" } }) do
    assert(not pcall(launch, key, args) and not options, vim.inspect(args))
  end

  -- Resolve the terminal host's theme with the real Nu module and a recording tuicr.
  assert(vim.uv.fs_copyfile(arg[1] .. "/.config/nushell/theme.nu", host .. "/theme.nu"))
  local override = host .. "/.local/state/theme/override.nuon"
  vim.fn.mkdir(vim.fs.dirname(override), "p")
  vim.fn.writefile({ "{mode: dark}" }, override)
  vim.fn.writefile({ "#!/bin/sh", [[test "$1" = --interactive && test "$2" = -c || exit 1]],
    [[export PATH="$HOME/.local/bin:$PATH"; exec nu -n -c "use ~/theme.nu *; $3"]] }, launcher)
  local recorder = host .. "/.local/bin/tuicr"
  vim.fn.writefile({ "#!/bin/sh", [[printf '%s\n' "$@"]],
    [[for arg in "$@"; do if [ "$arg" = --stdin ]; then cat; fi; done]] }, recorder)
  vim.fn.setfperm(recorder, "rwx------")
  assert(launch(key) == "--appearance\ndark\n-w\n")
  assert(options.cwd == host)
  local revisions = [[description("a b; $x") | @-]]
  assert(launch(key, { revisions = revisions, cwd = "/tmp/project root" }) ==
    "--appearance\ndark\n-r\n" .. revisions .. "\n")
  assert(options.cwd == "/tmp/project root")

  assert(launch(key, { pr = "org/repo#42" }) == "--appearance\ndark\npr\norg/repo#42\n")
  local token = string.rep("a", 32)
  local dir = host .. "/.local/state/dotfiles/reviews/" .. token
  vim.fn.mkdir(dir, "p")
  assert(launch(key, { revisions = revisions, handoff = token }) == "")
  assert(vim.deep_equal(vim.fn.readfile(dir .. "/export"), { "--appearance", "dark", "--stdout", "-r", revisions }))

  vim.fn.writefile({ "{mode: light}" }, override)
  assert(launch(key, { pr = "42", handoff = token }) == "")
  assert(vim.deep_equal(vim.fn.readfile(dir .. "/export"), { "--appearance", "light", "--stdout", "pr", "42" }))

  local jj = host .. "/.local/bin/jj"
  vim.fn.writefile({ "#!/bin/sh", [[printf '%s\n' "$@"]] }, jj)
  vim.fn.setfperm(jj, "rwx------")
  assert(launch(key, { from = "old id", to = "new id" }) ==
    "--appearance\nlight\n--stdin\ndiff\n--git\n--color\nnever\n--from\nold id\n--to\nnew id\n")
end)
vim.fn.delete(host, "rf")
assert(ok, err)
print("PASS Rex tuicr and scrollback use the terminal host's launcher and preserve arguments")

for key, mode in pairs({ m = "move", r = "resize" }) do
  local entry = bindings["cmd+b>" .. key]
  assert(entry.name == "client.mode.enter" and entry.args.name == mode)
  assert(modes[mode].exclusive)
  assert(bindings[mode .. "/esc"].name == "client.mode.exit")
  assert(bindings[mode .. "/enter"].name == "client.mode.exit")
end

local function press(key, block)
  local binding = bindings[key]
  local action = actions[binding.name]
  assert(action.repeats)
  action.run({ block_id = block }, binding.args)
end

local function expect_bounds(expected)
  for i, value in ipairs(expected) do
    assert(math.abs(floating.bounds[i] - value) < 1e-9, vim.inspect(floating.bounds))
  end
  assert(not queued)
end

press("move/h")
press("cmd+b>shift+k")
expect_bounds({ 0.05, 0.05, 0.8, 0.8 })
assert(bindings["resize/r"].name == "client.mode.exit")
for key, arrow in pairs({ h = "left", j = "down", k = "up", l = "right" }) do
  assert(vim.deep_equal(bindings["resize/" .. key], bindings["resize/" .. arrow]))
end
press("resize/right")
press("resize/j")
expect_bounds({ 0.05, 0.05, 0.85, 0.85 })
press("resize/h")
press("resize/up")
expect_bounds({ 0.05, 0.05, 0.8, 0.8 })
for _ = 1, 5 do press("move/l") end
expect_bounds({ 0.2, 0.05, 0.8, 0.8 })
for _ = 1, 8 do press("resize/shift+l") end
expect_bounds({ 0.2, 0.05, 0.8, 0.8 })
press("resize/shift+j")
expect_bounds({ 0.2, 0.05, 0.8, 0.95 })
for _ = 1, 8 do press("resize/shift+k") end
expect_bounds({ 0.2, 0.05, 0.8, 0.1 })

press("move/j", "tile")
assert(vim.deep_equal(queued, { "pane.move", { direction = "down" } }))
press("resize/shift+h", "tile")
assert(vim.deep_equal(queued, { "pane.resize", { direction = "left", amount = 15 } }))
print("PASS Rex pane modes, floating bounds and native tiled actions")
