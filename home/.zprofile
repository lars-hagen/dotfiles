# ~/.zprofile — login shells.
[[ -x /opt/homebrew/bin/brew ]] && eval "$(/opt/homebrew/bin/brew shellenv zsh)"

# Added by OrbStack: command-line tools and integration
# This won't be added again if you remove it.
source ~/.orbstack/shell/init.zsh 2>/dev/null || :

# Agent login shells that are not interactive switch to bash semantics here; ~/.zshrc does it otherwise.
if [[ ! -o interactive ]] && (( ${+functions[_agent_shell_options]} )); then _agent_shell_options; fi
