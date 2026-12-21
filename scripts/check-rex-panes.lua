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
local command
rex.block = { call = function() return { foreground = { cwd = host } } end }
rex.layout = { block = function(spec) return spec end }
rex.session.new_layer = function(layer)
  command = layer.layout.options.command
  return {}
end
local ctx = { block_id = "first", session_id = "test" }
local function launch(key)
  command = nil
  actions[bindings[key].name].run(ctx)
  local result = vim.system(command, { env = { HOME = host } }):wait()
  assert(result.code == 0, result.stderr)
  return result.stdout
end
local ok, err = pcall(function()
  assert(launch("cmd+b>cmd+r") == "--interactive\n-c\ntuicr -w\n")
  assert(vim.startswith(launch("cmd+o"), "--interactive\n-c\n^/bin/sh -c "))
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
