# Keep application writes to ~/.gitconfig and ~/.zprofile outside the checkout.
def install [name: string, source: string, directive: string] {
  let dest = $env.HOME | path join $name
  let tracked = $env.HOME | path join .dotfiles .config $source
  if ($tracked | path type) != file {
    error make {msg: $"Missing tracked configuration: ($tracked)"}
  }

  let kind = $dest | path type | default missing
  let local = match $kind {
    missing => ""
    file => { open --raw $dest }
    symlink => {
      if ($dest | path expand) != ($tracked | path expand) {
        error make {msg: $"Refusing to replace unrelated symlink: ($dest)"}
      }
      # Save the old contents, not another link into the checkout.
      let backup = mktemp -p $env.HOME $"($name).backup.XXXXXXXX"
      open --raw $dest | save --force $backup
      print $"Migrating ($dest); backup: ($backup)"
      ""
    }
    _ => { error make {msg: $"Expected a regular file: ($dest)"} }
  }

  if $kind == file {
    if $name == '.gitconfig' {
      let includes = ^git config --file $dest --path --get-all include.path | complete
      if $includes.exit_code > 1 { error make {msg: $includes.stderr} }
      if $tracked in ($includes.stdout | lines) { return }
    } else if $directive in ($local | lines) { return }
  }

  # Local settings follow the shared defaults. Rename over the link, never write through it.
  let tmp = mktemp -p $env.HOME $"($name).new.XXXXXXXX"
  $"($directive)\n($local)" | save --force $tmp
  mv --force $tmp $dest
}

install .gitconfig git/.gitconfig "[include]\n\tpath = ~/.dotfiles/.config/git/.gitconfig"
install .zprofile shell/.zprofile 'source "$HOME/.dotfiles/.config/shell/.zprofile"'
