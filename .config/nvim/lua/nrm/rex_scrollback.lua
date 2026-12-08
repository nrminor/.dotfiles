local M = {}

-- Match the ANSI colors in .config/rex/Catppuccin Macchiato. The rest of
-- the indexed palette is xterm's color cube and grayscale ramp.
local ansi = {
  0x494d64, 0xed8796, 0xa6da95, 0xeed49f, 0x8aadf4, 0xf5bde6, 0x8bd5ca, 0xb8c0e0,
  0x5b6078, 0xf2a7b2, 0xbde3b0, 0xf4e3c1, 0xadc5f7, 0xf493da, 0xa5ded6, 0xa5adcb,
}
local levels = { 0, 95, 135, 175, 215, 255 }
local function rgb(r, g, b)
  return r * 65536 + g * 256 + b
end

local function indexed(n)
  if n < 16 then
    return ansi[n + 1]
  end
  if n < 232 then
    local i = n - 16
    return rgb(levels[math.floor(i / 36) + 1], levels[math.floor(i / 6) % 6 + 1], levels[i % 6 + 1])
  end
  if n < 256 then
    return (8 + (n - 232) * 10) * 0x010101
  end
end

local flags = {
  ["1"] = "bold", ["3"] = "italic", ["4"] = "underline",
  ["7"] = "reverse", ["9"] = "strikethrough",
}
local underlines = { ["2"] = "underdouble", ["3"] = "undercurl", ["4"] = "underdotted", ["5"] = "underdashed" }
local channels = { ["38"] = "fg", ["48"] = "bg", ["58"] = "sp" }

-- Rex emits each attribute as its own SGR command and resets at row boundaries.
local function apply_sgr(style, code)
  if code == "0" or code == "" then
    return {}
  end
  local flag = flags[code] or underlines[code:match("^4:([2-5])$")]
  if flag then
    style[flag] = true
    return style
  end
  local channel, n = code:match("^(%d+);5;(%d+)$")
  if channels[channel] then
    style[channels[channel]] = indexed(tonumber(n))
    return style
  end
  local channel_rgb, r, g, b = code:match("^(%d+);2;(%d+);(%d+);(%d+)$")
  if channels[channel_rgb] then
    style[channels[channel_rgb]] = rgb(tonumber(r), tonumber(g), tonumber(b))
  end
  return style
end

local function skip_escape(line, pos, style)
  local last, args, command = select(2, line:find("^\27%[([0-?]*[ -/]*)([@-~])", pos))
  if last then
    return last + 1, command == "m" and apply_sgr(style, args) or style
  end
  if line:sub(pos + 1, pos + 1) == "]" then
    -- Rex emits OSC 8 hyperlink wrappers. Keep their text, not their targets.
    local stop = line:find("[\7\27]", pos + 2)
    if stop then
      return stop + (line:sub(stop, stop) == "\7" and 1 or 2), style
    end
  end
  return pos + 1, style
end

local function decode(line, add_span)
  line = line:gsub("\r$", "")
  local esc = line:find("\27", 1, true)
  if not esc then
    return line
  end
  local parts, style = {}, {}
  local pos, col = 1, 0
  while esc do
    if esc > pos then
      parts[#parts + 1] = line:sub(pos, esc - 1)
      if next(style) then
        add_span(col, col + esc - pos, style)
      end
      col = col + esc - pos
    end
    pos, style = skip_escape(line, esc, style)
    esc = line:find("\27", pos, true)
  end
  parts[#parts + 1] = line:sub(pos)
  if next(style) and pos <= #line then
    add_span(col, col + #line - pos + 1, style)
  end
  return table.concat(parts)
end

function M.highlight(buf)
  local ns = vim.api.nvim_create_namespace("rex-scrollback")
  local groups = {}
  local remaining = 100000
  local function group_for(style)
    local keys = vim.tbl_keys(style)
    table.sort(keys)
    local key = vim.json.encode(vim.tbl_map(function(k)
      return { k, style[k] }
    end, keys))
    if not groups[key] then
      local name = "RexScrollback" .. vim.fn.sha256(key):sub(1, 16)
      vim.api.nvim_set_hl(0, name, style)
      groups[key] = name
    end
    return groups[key]
  end

  -- Decode in batches to avoid keeping a second copy of large snapshots. If
  -- the highlight budget runs out, still strip codes from every line.
  for stop = vim.api.nvim_buf_line_count(buf), 1, -256 do
    local start = math.max(0, stop - 256)
    local lines = vim.api.nvim_buf_get_lines(buf, start, stop, true)
    local spans = {}
    for i = #lines, 1, -1 do
      lines[i] = decode(lines[i], function(from, to, style)
        if remaining > 0 then
          spans[#spans + 1] = { start + i - 1, from, to, group_for(style) }
          remaining = remaining - 1
        end
      end)
    end
    vim.api.nvim_buf_set_lines(buf, start, stop, true, lines)
    for _, span in ipairs(spans) do
      vim.api.nvim_buf_set_extmark(buf, ns, span[1], span[2], {
        end_col = span[3], hl_group = span[4], priority = vim.hl.priorities.syntax,
      })
    end
  end
  vim.bo[buf].modified = false
end

return M
