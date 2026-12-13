# Syntax-highlighting colors must be set before the plugin loads.
typeset -A ZSH_HIGHLIGHT_STYLES
ZSH_HIGHLIGHT_HIGHLIGHTERS=(main brackets)
ZSH_HIGHLIGHT_STYLES[default]='fg=blue'
ZSH_HIGHLIGHT_STYLES[path]='fg=blue'
ZSH_HIGHLIGHT_STYLES[single-hyphen-option]='fg=blue'
ZSH_HIGHLIGHT_STYLES[double-hyphen-option]='fg=blue'
ZSH_HIGHLIGHT_STYLES[arg0]='fg=cyan'
ZSH_HIGHLIGHT_STYLES[comment]='fg=246'

_brew=/opt/homebrew/share
[[ -f $_brew/zsh-autosuggestions/zsh-autosuggestions.zsh ]] && source $_brew/zsh-autosuggestions/zsh-autosuggestions.zsh
[[ -f $DOTFILES_DIR/vendor/fzf-tab/fzf-tab.plugin.zsh ]] && source $DOTFILES_DIR/vendor/fzf-tab/fzf-tab.plugin.zsh
[[ -f $_brew/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh ]] && source $_brew/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh
unset _brew
