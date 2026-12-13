# eza listings (skipped inside Claude Code so its tools see plain ls).
if [[ -z "$CLAUDECODE" ]] && command -v eza >/dev/null; then
  alias ls='eza -1 --color=auto --group-directories-first --icons=auto'
  alias la='eza -a --color=auto --group-directories-first --icons=auto'
  alias ll='eza -l --color=auto --group-directories-first --icons=auto'
  alias lsz='eza -al --color=auto --total-size --group-directories-first --icons=auto'
  alias lt='eza -aT --color=auto --group-directories-first --icons=auto'
  alias l.='eza -ald --color=auto --group-directories-first --icons=auto .*'
  compdef _ls eza
fi

# git
alias g='git'
alias gs='git status'
alias gc='git commit'
alias gp='git push'
alias ga='git add'
alias gaa='git add --all'
alias gap='git add -p'
alias gau='git add -u'
alias gl='git lg'

# tools
alias d='docker'
alias dps='docker ps'
alias dup='docker compose up'
alias ddown='docker compose down'

# python venvs
alias mkvenv='python3 -m venv venv && source venv/bin/activate'
alias workon='source ./venv/bin/activate'
alias workoff='deactivate'
alias rmvenv='deactivate 2>/dev/null; rm -rf venv/'

alias dots='cd $DOTFILES_DIR'
alias reload='exec zsh'

# agents
alias oc='opencode'
alias s='claude --model sonnet --dangerously-skip-permissions'
alias o='claude --model opus --dangerously-skip-permissions'
alias h='claude --model haiku --dangerously-skip-permissions'
alias tar='tar --no-xattrs --no-mac-metadata'
