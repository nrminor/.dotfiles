-- Exercise the checkout without relying on an installed helper or desktop.
local bin = vim.fn.tempname()
vim.fn.mkdir(bin)
assert(vim.uv.fs_symlink(vim.fn.exepath("nu"), bin .. "/nu"))
assert(vim.uv.fs_symlink(vim.fn.fnamemodify("scripts/clipcopy.nu", ":p"), bin .. "/clipcopy"))
vim.env.PATH = bin
vim.env.SSH_TTY, vim.env.SSH_CONNECTION, vim.env.TERM_PROGRAM = nil, nil, nil
vim.env.DISPLAY, vim.env.WAYLAND_DISPLAY = nil, nil

-- A pipe feeds the text, but only an actual terminal should receive the escape.
local output
local job = vim.fn.jobstart({ "nu", "--no-config-file", "-c", [["hello" | ^clipcopy]] }, {
	pty = true,
	stdout_buffered = true,
	on_stdout = function(_, lines)
		output = table.concat(lines, "\n")
	end,
})
assert(vim.fn.jobwait({ job }, 5000)[1] == 0, output)
assert(output == "\027]52;c;aGVsbG8=\007", vim.inspect(output))

local options = ".config/nvim/lua/nrm/core/options.lua"
dofile(options)
assert(not vim.g.clipboard, "Headless Neovim should not select OSC 52")
vim.api.nvim_list_uis = function()
	return { {} }
end
local function provider()
	return vim.trim(vim.fn.system({ "clipcopy", "--provider" }))
end

vim.env.DISPLAY = ":0"
assert(provider() == "osc52", "DISPLAY alone is not a provider")
assert(vim.uv.fs_symlink("/bin/cat", bin .. "/xclip"))
assert(provider() == "xclip")
dofile(options)
assert(not vim.g.clipboard, "Keep native clipboard handling on X11")
assert(vim.uv.fs_symlink("/bin/cat", bin .. "/wl-copy"))
vim.env.WAYLAND_DISPLAY = "wayland-0"
assert(provider() == "wl-copy", "Prefer Wayland over X11")

vim.env.DISPLAY, vim.env.WAYLAND_DISPLAY = nil, nil
dofile(options)
assert(vim.g.clipboard, "Use OSC 52 without a desktop")

local sent = {}
vim.api.nvim_ui_send = function(sequence)
	table.insert(sent, sequence)
end
vim.api.nvim_set_current_line("hello")
vim.cmd("normal! yy")
vim.cmd("normal! p")
assert(vim.deep_equal(sent, { "\027]52;c;aGVsbG8K\027\\" }), vim.inspect(sent))
assert(vim.deep_equal(vim.api.nvim_buf_get_lines(0, 0, -1, false), { "hello", "hello" }))
