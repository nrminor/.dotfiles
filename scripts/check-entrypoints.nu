use std/assert

let script = $env.FILE_PWD | path join entrypoints.nu
let home = mktemp -d
let shared = $home | path join .dotfiles .config
let git = $home | path join .gitconfig
let profile = $home | path join .zprofile
let git_source = $shared | path join git .gitconfig
let profile_source = $shared | path join shell .zprofile
mkdir ($shared | path join git) ($shared | path join shell)
"[core]\n\teditor = nvim\n" | save $git_source
"export SHARED=yes\n" | save $profile_source

with-env {HOME: $home, GIT_CONFIG_GLOBAL: $git, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: ($home | path join .config)} {
  # A fresh home, followed by writes from external tools and a repeat bootstrap.
  ^$nu.current-exe -n $script
  assert equal (^git config --global --includes --get core.editor) nvim
  assert equal (^zsh -f -c 'source ~/.zprofile; echo $SHARED') yes
  ^git config --global core.editor local
  "export LOCAL=yes\n" | save --append $profile
  let before = [ (open --raw $git) (open --raw $profile) ]
  ^$nu.current-exe -n $script
  assert equal [ (open --raw $git) (open --raw $profile) ] $before
  assert equal (^git config --global --includes --get core.editor) local
  assert equal (^zsh -f -c 'source ~/.zprofile; echo $SHARED:$LOCAL') 'yes:yes'

  # Existing local files retain their overrides when the defaults are added.
  "[core]\n\teditor = custom\n" | save --force $git
  "export SHARED=custom\n" | save --force $profile
  ^$nu.current-exe -n $script
  assert equal (^git config --global --includes --get core.editor) custom
  assert equal (^zsh -f -c 'source ~/.zprofile; echo $SHARED') custom

  rm $git $profile
  ^ln -s $git_source $git
  ^ln -s $profile_source $profile
  ^$nu.current-exe -n $script
  for dest in [$git $profile] {
    assert equal ($dest | path type) file
    let backups = glob $"($dest).backup.*"
    assert equal ($backups | length) 1
    let source = if $dest == $git { $git_source } else { $profile_source }
    assert equal (open --raw $backups.0) (open --raw $source)
  }
  assert equal (open --raw $git_source) "[core]\n\teditor = nvim\n"
  assert equal (open --raw $profile_source) "export SHARED=yes\n"

  rm $profile
  ^ln -s $git_source $profile
  let result = ^$nu.current-exe -n $script | complete
  assert ($result.exit_code != 0)
  assert ($result.stderr | str contains "unrelated symlink")
  assert equal ($profile | path type) symlink
}
rm -r $home
print 'PASS local Git and Zsh entrypoints'
