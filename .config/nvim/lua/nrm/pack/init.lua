local specs = require("nrm.pack.specs")
local parsers = require("nrm.pack.parsers")

local function ensure_fff(update)
	local binary = require("fff.download").get_binary_path()
	if not update and vim.fn.filereadable(binary) == 1 then
		return
	end

	-- TEMPORARY FFF WORKAROUND — REMOVE THIS AS SOON AS UPSTREAM CAN SCAN
	-- HIDDEN FILES IN PURE JUJUTSU WORKSPACES WITH ITS ZLOB RELEASE BINARY.
	--
	-- FFF currently treats "libgit2 found a Git worktree" as both permission to
	-- scan hidden paths and permission to collect Git status. Its prebuilt zlob
	-- binary therefore applies SKIP_HIDDEN to a pure `.jj` workspace and drops
	-- tracked trees such as `.config` and `.mise`. A source build using FFF's
	-- ripgrep walker respects this repository's `.gitignore` negations and keeps
	-- those files visible. Do not replace this with download_or_build_binary()
	-- until FFF separates hidden-path traversal from Git repository discovery.
	if vim.fn.executable("cargo") == 0 then
		error("FFF's temporary ripgrep build requires cargo in PATH")
	end

	vim.api.nvim_echo({ { "Building FFF with Cargo; this may take several minutes…" } }, true, {})
	vim.cmd.redraw()
	local plugin_root = vim.fn.fnamemodify(binary, ":h:h:h")
	local result = vim.system({
		"cargo",
		"build",
		"--release",
		"--locked",
		"--no-default-features",
		"--features",
		"ripgrep",
		"--package",
		"fff-nvim",
	}, { cwd = plugin_root, text = true }):wait(600000)

	if result.code ~= 0 or vim.fn.filereadable(binary) == 0 then
		error("Cargo failed to produce " .. binary .. ":\n" .. (result.stderr or "unknown error"))
	end
end

local function ensure_parsers(update)
	local config = require("nvim-treesitter.config")
	local parser_dir = config.get_install_dir("parser")
	local query_dir = config.get_install_dir("queries")
	local missing = vim.tbl_filter(function(lang)
		return vim.fn.filereadable(vim.fs.joinpath(parser_dir, lang .. ".so")) == 0
			or vim.fn.isdirectory(vim.fs.joinpath(query_dir, lang)) == 0
	end, parsers.languages)

	local treesitter = require("nvim-treesitter")
	-- The installer considers queries alone an installation. Force only incomplete pairs.
	if #missing > 0 and not treesitter.install(missing, { force = true }):wait(300000) then
		error("Tree-sitter repair failed for: " .. table.concat(missing, ", "))
	end
	if update and not treesitter.update(parsers.languages):wait(300000) then
		error("Tree-sitter parser update failed")
	end
end

local function maintain(repair, update)
	local ok, err = pcall(repair, update)
	if not ok then
		-- A failed build must not prevent the theme and other plugins from loading.
		vim.schedule(function()
			vim.notify(tostring(err), vim.log.levels.ERROR)
		end)
	end
end

vim.api.nvim_create_autocmd("User", {
	pattern = "TSUpdate",
	desc = "Register custom Tree-sitter parsers",
	callback = parsers.register_custom_parsers,
})

vim.api.nvim_create_autocmd("PackChanged", {
	desc = "Rebuild native artifacts on plugin updates",
	callback = function(event)
		local change = event.data
		if change.kind ~= "update" then
			return
		end
		if change.spec.name == "fff" then
			maintain(ensure_fff, true)
		elseif change.spec.name == "nvim-treesitter" then
			maintain(ensure_parsers, true)
		end
	end,
})

vim.pack.add(specs, { confirm = false, load = false })

-- Check after installation too: interrupted builds do not emit another install event.
maintain(ensure_fff, false)
maintain(ensure_parsers, false)
