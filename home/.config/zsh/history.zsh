HISTSIZE=200000
SAVEHIST=100000
setopt SHARE_HISTORY EXTENDED_HISTORY HIST_LEX_WORDS
setopt HIST_IGNORE_SPACE HIST_IGNORE_DUPS HIST_REDUCE_BLANKS

# Work / personal history files. `toggle_mode` switches; [P] marks personal mode.
HISTFILE_WORK="$HOME/.zsh_history"
HISTFILE_PERSONAL="$HOME/.zsh_history_p"
export HISTFILE="$HISTFILE_WORK"

switch_mode() {
  if [[ "$HISTFILE" == "$HISTFILE_WORK" ]]; then
    export HISTFILE="$HISTFILE_PERSONAL" PERSONAL_MODE=1
  else
    export HISTFILE="$HISTFILE_WORK"; unset PERSONAL_MODE
  fi
  fc -R
  zle && zle reset-prompt
}
alias toggle_mode='switch_mode'

# Skip editor capability probes in history.
zshaddhistory() { [[ $1 != "echo 'Terminal capability test'"* ]] }
