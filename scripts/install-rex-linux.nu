def linux-arch [] {
  let libc = ^getconf GNU_LIBC_VERSION | complete
  let v = $libc.stdout | parse -r '^glibc (?<major>\d+)\.(?<minor>\d+)'
  if (
    $libc.exit_code != 0 or ($v | is-empty) or ($v.0.major | into int) < 2
    or ($v.0.major == "2" and ($v.0.minor | into int) < 26)
  ) {
    error make {msg: "The pinned Rex Linux builds require glibc 2.26 or newer."}
  }
  match (^uname -m | str trim) {
    x86_64 => "amd64"
    aarch64 => "arm64"
    _ => { error make {msg: "Rex requires x86-64 or ARM64 Linux."} }
  }
}

def installed-release [cli: path, receipts: path] {
  if not ($cli | path exists --no-symlink) { return null }
  if ($cli | path type) != "file" {
    error make {msg: $"Refusing to replace unmanaged ($cli)."}
  }
  let receipt = $receipts | path join (open --raw $cli | hash sha256)
  if ($receipt | path type) != "file" {
    error make {msg: $"Refusing to replace unmanaged or modified ($cli)."}
  }
  if (^test -x $cli | complete).exit_code != 0 {
    error make {msg: $"Rex is not executable: ($cli)"}
  }
  open --raw $receipt
}

# The upstream --user installer also enables a service. Bootstrap only the binary.
def main [] {
  let arch = linux-arch
  const release = path self ../.config/rex/linux-release.json
  let pin = open $release
  let digest = $pin.sha256 | get $arch
  if $pin.revision !~ '^[a-f0-9]{40}$' or $digest !~ '^[a-f0-9]{64}$' {
    error make {msg: "Rex requires an exact release revision and SHA-256."}
  }

  let bin = $env.HOME | path join .local/bin
  let cli = $bin | path join rex
  let state = $env.XDG_STATE_HOME? | default ($env.HOME | path join .local/state)
  let receipts = $state | path join dotfiles/rex
  let installed = installed-release $cli $receipts
  if $installed == $digest { return }

  # Stage beside the destination so publication never truncates a running executable.
  mkdir $bin
  let work = mktemp --directory --tmpdir-path $bin .rex-install.XXXXXX
  try {
    let archive = $work | path join rex.tar.gz
    let staged = $work | path join rex
    ^curl --fail --location --silent --show-error --max-time 120 --proto '=https' --proto-redir '=https' (
      $"https://blob.superlogical.com/download/rex/stable/($pin.revision)/rex-linux-($arch).tar.gz"
    ) --output $archive
    if (open --raw $archive | hash sha256) != $digest {
      error make {msg: "Rex archive checksum mismatch; refusing to extract."}
    }
    ^tar -xzf $archive -C $work rex
    ^chmod 755 $staged
    let version = ^$staged --autostart=false version --json | from json
    if $version.rex_version != $pin.version or $version.commit != $pin.revision {
      error make {msg: "Rex binary does not match the pinned release."}
    }

    # Key receipts by binary hash so a crash before publication leaves the old one valid.
    if (installed-release $cli $receipts) != $installed {
      error make {msg: $"Rex changed during download; leaving ($cli) alone."}
    }
    mkdir $receipts
    let receipt = $receipts | path join (open --raw $staged | hash sha256)
    $digest | save --force $receipt
    if $installed == null {
      # link(2) fails rather than replacing a concurrent first install.
      ^ln $staged $bin
    } else {
      mv --force $staged $cli
    }
  } catch {|err|
    rm --recursive --force $work
    error make $err
  }
  rm --recursive --force $work
  print $"Installed Rex ($pin.version). No server started or restarted."
}
