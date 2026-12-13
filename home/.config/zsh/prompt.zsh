command -v starship >/dev/null && eval "$(starship init zsh)"

# Prepend a green [P] while in personal history mode (runs after starship's precmd).
_personal_mode_indicator() { [[ -n "$PERSONAL_MODE" ]] && PROMPT="%F{green}[P]%f $PROMPT" }
precmd_functions+=(_personal_mode_indicator)
