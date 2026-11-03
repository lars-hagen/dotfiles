# together completions
fpath=(/Users/lars/.zsh/completions $fpath)
typeset -U PATH

# Detect OS
OS=$(uname)

# Set dotfiles directory
export DOTFILES_DIR="$HOME/dotfiles"

# Set PATH early so binaries are available for initialization
export PATH=$DOTFILES_DIR/scripts/bin:$PATH

# History settings
HISTFILE=~/.zsh_history
HISTSIZE=200000
SAVEHIST=100000

setopt SHARE_HISTORY     # Share command history between multiple zsh sessions (includes incremental append)
setopt EXTENDED_HISTORY  # Save timestamp and duration information
setopt HIST_LEX_WORDS    # Better word parsing for history debugging

# Prevent "no matches found" error when using square brackets
setopt NO_NOMATCH

# Enable inline comments in interactive shell (bash compatibility)
setopt INTERACTIVE_COMMENTS

# Hide the percent sign for missing newlines (still preserves output)
PROMPT_EOL_MARK=''

# Filter out VSCode Augment extension's terminal capability test from history
zshaddhistory() {
  # Skip VSCode Augment extension's terminal capability test command
  [[ $1 == "echo 'Terminal capability test'"* ]] && return 1
  return 0
}

# Initialize Starship prompt
eval "$(starship init zsh)"

# Work/personal history mode toggle (ported from v1)
HISTFILE_WORK="$HOME/.zsh_history"
HISTFILE_PERSONAL="$HOME/.zsh_history_p"
export HISTFILE="$HISTFILE_WORK"   # default to work mode

switch_mode() {
    if [[ "$HISTFILE" == "$HISTFILE_WORK" ]]; then
        export HISTFILE="$HISTFILE_PERSONAL"
        export PERSONAL_MODE=1
    else
        export HISTFILE="$HISTFILE_WORK"
        unset PERSONAL_MODE
    fi
    fc -R                     # reload history from the now-active file
    zle && zle reset-prompt   # refresh prompt if zle is active
}
alias toggle_mode='switch_mode'

# Prepend a green [P] to the starship prompt while in personal mode.
# Registered after starship so it runs later in precmd and can amend $PROMPT.
_personal_mode_indicator() {
    [[ -n "$PERSONAL_MODE" ]] && PROMPT="%F{green}[P]%f $PROMPT"
}
precmd_functions+=(_personal_mode_indicator)

# ZSH completion setup (OS-specific)
if [[ "$OS" == "Darwin" ]]; then
    FPATH=/opt/homebrew/share/zsh/site-functions:$FPATH
else
    FPATH=/usr/share/zsh/site-functions:$FPATH
fi

# Add dotfiles bin to completion path
fpath=($DOTFILES_DIR/scripts/bin $fpath)

# Optimize completion system
autoload -Uz compinit
# Only regenerate compdump once a day
if [[ -n ~/.zcompdump(#qN.mh+24) ]]; then
  compinit
else
  compinit -C
fi

# Configure zsh-syntax-highlighting colors (must be set before plugin loads)
typeset -A ZSH_HIGHLIGHT_STYLES
ZSH_HIGHLIGHT_HIGHLIGHTERS=(main brackets)
ZSH_HIGHLIGHT_STYLES[default]='fg=blue'
ZSH_HIGHLIGHT_STYLES[path]='fg=blue'
ZSH_HIGHLIGHT_STYLES[single-hyphen-option]='fg=blue'
ZSH_HIGHLIGHT_STYLES[double-hyphen-option]='fg=blue'
ZSH_HIGHLIGHT_STYLES[arg0]='fg=cyan'
ZSH_HIGHLIGHT_STYLES[comment]='fg=246'

# Load zsh plugins and fzf keybindings (Homebrew)
[[ -f /opt/homebrew/share/zsh-autosuggestions/zsh-autosuggestions.zsh ]] && source /opt/homebrew/share/zsh-autosuggestions/zsh-autosuggestions.zsh
[[ -f /opt/homebrew/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh ]] && source /opt/homebrew/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh
[[ -f $DOTFILES_DIR/fzf-tab/fzf-tab.plugin.zsh ]] && source $DOTFILES_DIR/fzf-tab/fzf-tab.plugin.zsh
[[ -t 0 && -t 1 && -f /opt/homebrew/opt/fzf/shell/key-bindings.zsh ]] && source /opt/homebrew/opt/fzf/shell/key-bindings.zsh

# Disable npm preview
zstyle ':fzf-tab:complete:npm:' fzf-preview ''


# Only use eza aliases in interactive shells (not Claude Code)
if [[ -z "$CLAUDECODE" ]]; then
  # Alias ls to eza with desired options
  alias ls='eza -1 --color=auto --group-directories-first --icons=auto'

  # Preserve default ls completion for the eza alias
  compdef _ls eza

  alias lsz='eza -al --color=auto --total-size --group-directories-first --icons=auto' # include file size
  alias la='eza -a --color=auto --group-directories-first --icons=auto'  # all files and dirs
  alias ll='eza -l --color=auto --group-directories-first --icons=auto'  # long format
  alias lt='eza -aT --color=auto --group-directories-first --icons=auto' # tree listing
  alias l.='eza -ald --color=auto --group-directories-first --icons=auto .*' # show only dotfiles
fi

# -- Use fd instead of fzf --
# Set the default command for fzf to use fd, including hidden files but excluding .git
export FZF_DEFAULT_COMMAND="fd --hidden --strip-cwd-prefix --exclude .git"

# Use the same command for CTRL-T (file/directory search) as the default command
export FZF_CTRL_T_COMMAND="$FZF_DEFAULT_COMMAND"

# Set ALT-C (change directory) to only search for directories, including hidden ones but excluding .git
export FZF_ALT_C_COMMAND="fd --type=d --hidden --strip-cwd-prefix --exclude .git"

# Use fd (https://github.com/sharkdp/fd) for listing path candidates.
# - The first argument to the function ($1) is the base path to start traversal
# - See the source code (completion.{bash,zsh}) for the details.
_fzf_compgen_path() {
  fd --hidden --exclude .git . "$1"
}

# Use fd to generate the list for directory completion
_fzf_compgen_dir() {
  fd --type=d --hidden --exclude .git . "$1"
}

# Advanced customization of fzf options via _fzf_comprun function
# - The first argument to the function is the name of the command.
# - You should make sure to pass the rest of the arguments to fzf.
_fzf_comprun() {
  local command=$1
  shift

  case "$command" in
    cd)           fzf --preview 'tree -C {} | head -200'   "$@" ;;
    export|unset) fzf --preview "eval 'echo \$'{}"         "$@" ;;
    ssh)          fzf --preview 'dig {}'                   "$@" ;;
    *)            fzf --preview 'bat -n --color=always {}' "$@" ;;
  esac
}

# disable sort when completing `git checkout`
zstyle ':completion:*:git-checkout:*' sort false

# set descriptions format to enable group support
# NOTE: don't use escape sequences here, fzf-tab will ignore them
zstyle ':completion:*:descriptions' format '[%d]'

# Use color for single groups in fzf-tab
zstyle ':fzf-tab:*' single-group color

# set list-colors to enable filename colorizing
zstyle ':completion:*' list-colors ${(s.:.)LS_COLORS}

# force zsh not to show completion menu, which allows fzf-tab to capture the unambiguous prefix
zstyle ':completion:*' menu no

# preview directory's content with eza when completing cd
zstyle ':fzf-tab:complete:cd:*' fzf-preview 'eza -1 --color=auto $realpath'

# disable preview for options
zstyle ':fzf-tab:complete:*:options' fzf-preview ''

# switch group using `<` and `>`
zstyle ':fzf-tab:*' switch-group '<' '>'

# Enable the use of FZF_DEFAULT_OPTS for fzf-tab (by default, fzf-tab ignores these options)
zstyle ':fzf-tab:*' use-fzf-default-opts true

# Configure zstyle for better completion behavior
zstyle ':completion:*' matcher-list 'r:|=*' 'l:|=* r:|=*'  # Enable fuzzy matching for completions

# set default options for fzf, binding Ctrl+/ to toggle preview
export FZF_DEFAULT_OPTS="--bind 'ctrl-/:toggle-preview'"

# Environment variables
export EDITOR="code --wait"
export MAX_MCP_OUTPUT_TOKENS="50000"
export CLAUDE_CODE_MAX_OUTPUT_TOKENS="50000"

# Linux-specific
if [[ "$OS" == "Linux" ]]; then
    alias pbcopy='xsel --clipboard'
    alias pbpaste='xsel --clipboard'
    export PATH=$PATH:/usr/local/go/bin
fi

alias treegithub="echo 'pwd' && echo $(pwd) && echo 'tree -a -I '.git' -L 8' && tree -a -I '.git' -L 8"

# Function to create and execute temporary scripts
temp_script() {
    local tmp_script="/tmp/script.sh"      # Path to the temporary script file

    vim "$tmp_script"                      # Open Vim to edit the script

    if [[ -s "$tmp_script" ]]; then        # Check if script is non-empty
        chmod +x "$tmp_script"             # Make the script executable
        "$tmp_script"                      # Run the script
    else
        echo "Script was empty. Nothing to run."    # Message if script was empty
    fi
}

# Terminal title configuration
# Update terminal title to show current directory
precmd() {
  local dir="${PWD/#$HOME/~}"
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    local repo_root=$(git rev-parse --show-toplevel)
    local repo_name=$(basename "$repo_root")
    local path_above_repo=${repo_root%/*}
    local path_in_repo=${PWD#$repo_root}

    # Convert path above repo to abbreviated form (~/a/b), including the last directory
    local abbreviated_path=$(echo ${path_above_repo/#$HOME/\~} | sed 's:\([^/]\)[^/]*/:\1/:g; s:/[^/]*$:/r:')

    # Handle root of repository differently
    if [[ -z "$path_in_repo" ]]; then
      dir="${abbreviated_path}/${repo_name}"
    else
      dir="${abbreviated_path}/${repo_name}${path_in_repo}"
    fi
  fi

  echo -ne "\033]0;${dir}\007"
}

# Update terminal title to show running command and current directory
preexec() {
  echo -ne "\033]0;[${1}] ${PWD/#$HOME/~}\007"
}

# Git aliases
alias g='git'
alias gs='git status'
alias gc='git commit'
alias gp='git push'
alias gl='git log --pretty=format:"%C(yellow)%h%Creset %C(blue)%ad%Creset %C(cyan)%an%Creset %C(green)%s%Creset" --date=short'
alias ga='git add'
alias gaa='git add --all'
alias gap='git add -p'
alias gau='git add -u'

# OpenCode alias
alias oc='opencode'

# Claude aliases
alias s="claude --model sonnet --dangerously-skip-permissions"
alias o="claude --model opus --dangerously-skip-permissions"
alias h="claude --model haiku --dangerously-skip-permissions"

# Docker aliases
alias d='docker'
alias dps='docker ps'
alias dup='docker-compose up'
alias ddown='docker-compose down'

# Python virtual environment
alias mkvenv='python -m venv venv && source venv/bin/activate'
alias workon='source ./venv/bin/activate'
alias workoff='deactivate'
alias rmvenv='deactivate 2>/dev/null; rm -rf venv/'



export PATH="$HOME/go/bin:$PATH"

# Custom function: run command N times
run() {
    local n=1
    [[ "$1" == "-n" ]] && { n="$2"; shift 2; }
    for i in $(seq $n); do "$@"; done
}

export PATH="/Users/lars/.bun/bin:$PATH"
export PYTORCH_ENABLE_MPS_FALLBACK=1

# Added by Antigravity
export PATH="/Users/lars/.antigravity/antigravity/bin:$PATH"

# >>> grok installer >>>
export PATH="$HOME/.grok/bin:$PATH"
fpath=(~/.grok/completions/zsh $fpath)
autoload -Uz compinit && compinit -C
# <<< grok installer <<<


# Added by Cap
export PATH="/Users/lars/.cap/bin:$PATH"

# Added by LM Studio CLI (lms)
export PATH="$PATH:/Users/lars/.lmstudio/bin"
# End of LM Studio CLI section

# QODER_DISPATCHER_PATH v1
path=("$HOME/.qoder/entry" ${path:#"$HOME/.qoder/entry"})
export PATH
# END QODER_DISPATCHER_PATH v1

# T3 Code's embedded terminal ignores ANSI palettes from themes, so push the
# cmux/Ghostty (Argonaut) palette via OSC escape sequences — T3 Code only.
if [[ -o interactive && "$__CFBundleIdentifier" == com.t3tools.t3code* ]]; then
  () {
    local -a pal=(232323 ff000f 8ce10b ffb900 008df8 6d43a6 00d8eb ffffff
                  7a7f93 ff2740 abe15b ffd242 0092ff 9a5feb 67fff0 ffffff)
    local i
    for i in {0..15}; do printf '\e]4;%d;#%s\a' $i ${pal[i+1]}; done
    printf '\e]10;#ffffff\a\e]12;#ffffff\a'
  }
fi
export PATH=/Users/lars/.cmuxterm/cmux-cli-shims/B761CDE8-C429-4549-A94B-86B654C94A7C:/Applications/cmux.app/Contents/Resources/bin:/Users/lars/.qoder/entry:/Users/lars/.cap/bin:/Users/lars/.grok/bin:/Users/lars/.antigravity/antigravity/bin:/Users/lars/.bun/bin:/Users/lars/go/bin:/Users/lars/dotfiles/scripts/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/System/Cryptexes/App/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin:/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/local/bin:/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/bin:/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/appleinternal/bin:/pkg/env/global/bin:/Library/Apple/usr/bin:/opt/metasploit-framework/bin:/opt/homebrew/opt/node@24/bin:/Users/lars/.local/bin:/Applications/Keybase.app/Contents/SharedSupport/bin:/Users/lars/.orbstack/bin:/Users/lars/.lmstudio/bin:/Users/lars/bin

# cmux's pi wrapper injects `-e <ext>` before the args, which breaks pi subcommands (pi config -> prompt).
# Skip the wrapper's hooks when the first arg is a subcommand.
pi() {
  case "$1" in
    config|install|remove|uninstall|update|list|auth|mcp) CMUX_PI_HOOKS_DISABLED=1 command pi "$@" ;;
    *) command pi "$@" ;;
  esac
}
