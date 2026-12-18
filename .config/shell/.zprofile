if [[ -d "$HOME/.docker/bin" && ":$PATH:" != *":$HOME/.docker/bin:"* ]]; then
	export PATH="$PATH:$HOME/.docker/bin"
fi

# ============================================================================
# Login shell initialization
# Runs once at login, before .zshrc
# ============================================================================

# Display system info on login
# if command -v fastfetch >/dev/null 2>&1; then
# 	echo ""
# 	fastfetch
# 	echo ""
# fi

# Check if nix flake needs updating (once per login)
if command -v nix >/dev/null 2>&1; then
	FLAKE_DIR="$HOME/.dotfiles/.config/nix"
	if [ -f "$FLAKE_DIR/flake.lock" ]; then
		# Check if flake.lock is older than 7 days (follow symlinks with -L)
		if [ -n "$(find -L "$FLAKE_DIR/flake.lock" -mtime +7 2>/dev/null)" ]; then
			echo "💡 Tip: Your nix flake hasn't been updated in over a week."
			echo "   Run sysupdate in Nushell to update and rebuild."
		fi
	fi
fi
