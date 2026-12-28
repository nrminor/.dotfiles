#!/usr/bin/env nu

def osc52-copy [text: string] {
  let payload = $text | encode base64
  let sequence = [(char --unicode "1b") "]52;c;" $payload (char bel)] | str join
  print -n $sequence
}

def clipboard-provider [] {
  if ($env.SSH_TTY? | is-not-empty) or ($env.SSH_CONNECTION? | is-not-empty) {
    "osc52"
  } else if $nu.os-info.name == "macos" and (which pbcopy | is-not-empty) {
    "pbcopy"
  } else if ($env.WAYLAND_DISPLAY? | is-not-empty) and (which wl-copy | is-not-empty) {
    "wl-copy"
  } else if ($env.DISPLAY? | is-not-empty) and (which xclip | is-not-empty) {
    "xclip"
  } else {
    "osc52"
  }
}

def main [
  --provider # Report the provider for a terminal client without reading stdin.
] {
  let selected = clipboard-provider
  if $provider { return $selected }
  if $selected == "osc52" and not (is-terminal --stdout) {
    error make { msg: "OSC 52 clipboard copying requires a terminal on stdout" }
  }

  let text = open --raw /dev/stdin | decode utf-8
  match $selected {
    "osc52" => { osc52-copy $text }
    "xclip" => { $text | ^xclip -selection clipboard }
    _ => { $text | ^$selected }
  }
}
