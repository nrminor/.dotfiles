vim.opt.runtimepath:prepend(vim.fs.joinpath(arg[1], ".config", "nvim"))
local viewer = require("nrm.rex_scrollback")
local buf = vim.api.nvim_get_current_buf()
vim.bo.undolevels = -1

local lines = {
  "prompt> \27[0m\27[1m\27[38;5;2mok\27[0m\r",
  "é \27[0m\27[38;2;245;80;30m🙂\27[0m tail\r",
  "\27]8;;https://example.com\27\\link\27]8;;\27\\\r",
}
for i = 4, 256 do
  lines[i] = "plain"
end
lines[257] = "\27[0m\27[4:3m\27[48;5;130m\27[58;2;80;50;70mend\27[0m"
vim.api.nvim_buf_set_lines(buf, 0, -1, true, lines)
viewer.highlight(buf)

lines[1], lines[2], lines[3], lines[257] = "prompt> ok", "é 🙂 tail", "link", "end"
assert(vim.deep_equal(vim.api.nvim_buf_get_lines(buf, 0, -1, true), lines))
assert(not vim.bo.modified)

local ns = vim.api.nvim_get_namespaces()["rex-scrollback"]
local marks = vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, { details = true })
assert(#marks == 3)
local function check_mark(i, row, col, end_col, style)
  local _, actual_row, actual_col, details = unpack(marks[i])
  assert(actual_row == row and actual_col == col and details.end_col == end_col, vim.inspect(marks[i]))
  local actual = vim.api.nvim_get_hl(0, { name = details.hl_group })
  actual.cterm = nil -- Neovim mirrors text attributes into cterm.
  assert(vim.deep_equal(actual, style), vim.inspect(actual))
end
check_mark(1, 0, 8, 10, { bold = true, fg = 0xa6da95 })
check_mark(2, 1, 3, 7, { fg = 0xf5501e })
check_mark(3, 256, 0, 3, { undercurl = true, bg = 0xaf5f00, sp = 0x503246 })
print("PASS Rex VT colors are highlights; buffer text and Unicode byte offsets stay intact")
