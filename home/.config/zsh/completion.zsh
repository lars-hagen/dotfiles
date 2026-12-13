fpath=(/opt/homebrew/share/zsh/site-functions "$HOME/.zsh/completions" $fpath)
[[ -d "$HOME/.grok/completions/zsh" ]] && fpath=("$HOME/.grok/completions/zsh" $fpath)

autoload -Uz compinit
# Rebuild the completion dump at most once a day.
if [[ -n ~/.zcompdump(#qN.mh+24) ]]; then compinit; else compinit -C; fi

zstyle ':completion:*' matcher-list 'r:|=*' 'l:|=* r:|=*'   # fuzzy-ish matching
zstyle ':completion:*' list-colors ${(s.:.)LS_COLORS}
zstyle ':completion:*' menu no                              # let fzf-tab take over
zstyle ':completion:*:descriptions' format '[%d]'
zstyle ':completion:*:git-checkout:*' sort false

[[ -s "$HOME/.bun/_bun" ]] && source "$HOME/.bun/_bun"
