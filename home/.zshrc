# ~/.zshrc — interactive shells. Each piece lives in ~/.config/zsh/.
for _f in options history completion prompt plugins fzf aliases functions title t3; do
  [[ -f "$ZDOTCONF/$_f.zsh" ]] && source "$ZDOTCONF/$_f.zsh"
done
unset _f

# Machine-specific additions (installers love to append here; keep them out of git).
[[ -f "$HOME/.zshrc.local" ]] && source "$HOME/.zshrc.local"

# Agent commands switch to bash semantics only after the config above has loaded.
if (( ${+functions[_agent_shell_options]} )); then _agent_shell_options; fi
