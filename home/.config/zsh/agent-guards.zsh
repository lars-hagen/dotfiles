# Guards for commands that a coding agent runs through `zsh -c`. Sourced from ~/.zshenv.
# Prefer native file readers; Codex uses shell reads because it has no native reader.

# Agents write bash: split unquoted $var into words, keep backslashes in echo, and use
# 0-based arrays where `$c:h` stays literal text (modifiers and subscripts need braces), as bash does.
# Startup files are written for zsh semantics, so login and interactive shells apply these
# at the end of ~/.zprofile or ~/.zshrc instead, right before the agent's command runs.
_agent_shell_options() { setopt SH_WORD_SPLIT BSD_ECHO KSH_ARRAYS; }
[[ -o login || -o interactive ]] || _agent_shell_options

zmodload -F zsh/stat b:zstat 2>/dev/null || return 0

# Where the agent collects command output. Output that goes there lands in the agent's context.
typeset -g _agent_stdout_id=""
() {
  local -A out
  zstat -H out -f 1 2>/dev/null && _agent_stdout_id="${out[device]}:${out[inode]}"
}

# Outside Codex, `cat <file>` straight into the agent's output stops with a hint. Heredocs, stdin, pipes,
# `$(cat …)` and redirects to a file still work. `cat --agent-bypass …` always runs.
cat() {
  if [[ $1 == --agent-bypass ]]; then
    shift
    command cat "$@"
    return
  fi
  # Shell snapshots can omit Codex's environment markers, so also check the parent process.
  if [[ -n $CODEX_THREAD_ID || ${$(command ps -p $PPID -o comm= 2>/dev/null):t} == codex ]]; then
    command cat "$@"
    return
  fi
  local arg reads=0 options=1
  for arg in "$@"; do
    if (( options )) && [[ $arg == -- ]]; then options=0; continue; fi
    if (( options )) && [[ $arg == -?* ]]; then continue; fi
    if [[ $arg != - ]]; then reads=1; break; fi
  done
  if (( reads )) && [[ -n $_agent_stdout_id ]]; then
    local -A out
    if zstat -H out -f 1 2>/dev/null && [[ "${out[device]}:${out[inode]}" == $_agent_stdout_id ]]; then
      print -u2 "cat: read files with your native file tool, not cat."
      print -u2 "If the native tool truly cannot do what you need, run: cat --agent-bypass ${(j: :)${(q-)@}}"
      return 2
    fi
  fi
  command cat "$@"
}
