# ~/.zshenv — read by every zsh, including non-interactive agent shells (`zsh -c`).
# Keep it to PATH and environment. Secrets go in ~/.zshenv.local (untracked).

typeset -U path PATH

# Homebrew and system paths first, so agent tools always find them.
path=(/opt/homebrew/bin /opt/homebrew/sbin /usr/local/bin /usr/bin /bin /usr/sbin /sbin $path)

# node@24 is keg-only; put it ahead of Homebrew so its node/npm win.
[[ -d /opt/homebrew/opt/node@24/bin ]] && path=(/opt/homebrew/opt/node@24/bin $path)

# User-level bins.
path=("$HOME/.local/bin" "$HOME/.bun/bin" $path)

# Optional tool bins, added only when installed.
for _d in "$HOME/bin" "$HOME/go/bin" "$HOME/.cap/bin" "$HOME/.grok/bin" "$HOME/.antigravity/antigravity/bin" \
          "$HOME/.lmstudio/bin" /opt/metasploit-framework/bin \
          /Applications/Keybase.app/Contents/SharedSupport/bin; do
  [[ -d $_d ]] && path+=("$_d")
done
[[ -d "$HOME/.qoder/entry" ]] && path=("$HOME/.qoder/entry" $path)
unset _d
export PATH

export DOTFILES_DIR="$HOME/dotfiles"
export ZDOTCONF="$HOME/.config/zsh"

# Keep macOS extended attributes and AppleDouble files out of tar archives.
export COPYFILE_DISABLE=1

# Share Terraform provider downloads between stacks and repos.
export TF_PLUGIN_CACHE_DIR="$HOME/.terraform.d/plugin-cache"

export DOCKER_BUILDKIT=1
export HF_HUB_DISABLE_XET=1
export PYTORCH_ENABLE_MPS_FALLBACK=1
export MODELSCOPE_ENDPOINT=modelscope.ai
export MAX_MCP_OUTPUT_TOKENS=50000
export CLAUDE_CODE_MAX_OUTPUT_TOKENS=50000
# Keep OpenCode off ~/.claude/CLAUDE.md and ~/.claude/skills; it reads ~/.agents itself.
export OPENCODE_DISABLE_CLAUDE_CODE=1
[[ -x "$HOME/.local/bin/my-askpass" ]] && export SUDO_ASKPASS="$HOME/.local/bin/my-askpass"

[[ -f "$HOME/.zshenv.local" ]] && source "$HOME/.zshenv.local"

# Commands from a coding agent (`zsh -c` with an agent marker) get the guards in agent-guards.zsh.
# Your terminal and zsh scripts run as files do not.
if [[ -n $ZSH_EXECUTION_STRING && ( -n $AI_AGENT || -n $CLAUDECODE || -n $OPENCODE_SESSION_ID || -n ${(M)${(k)parameters}:#CODEX_*} ) ]]; then
  [[ -f "$ZDOTCONF/agent-guards.zsh" ]] && source "$ZDOTCONF/agent-guards.zsh"
fi
