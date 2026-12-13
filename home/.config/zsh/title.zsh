# Terminal title: abbreviated repo path when idle, "[command] dir" while running.
autoload -Uz add-zsh-hook

_title_precmd() {
  local dir="${PWD/#$HOME/~}" root
  if root=$(git rev-parse --show-toplevel 2>/dev/null); then
    local above=${root%/*} rel=${PWD#$root}
    local short=$(echo ${above/#$HOME/\~} | sed 's:\([^/]\)[^/]*/:\1/:g; s:/[^/]*$:/r:')
    dir="${short}/${root:t}${rel}"
  fi
  print -n "\e]0;${dir}\a"
}
_title_preexec() { print -n "\e]0;[${1}] ${PWD/#$HOME/~}\a" }

add-zsh-hook precmd _title_precmd
add-zsh-hook preexec _title_preexec
