setopt NO_NOMATCH            # Don't error on unmatched globs like foo[1]
setopt INTERACTIVE_COMMENTS  # Allow # comments at the prompt
setopt AUTO_CD               # `dir` alone cds into it
PROMPT_EOL_MARK=''           # Hide the % for output without a trailing newline

if command -v code >/dev/null; then
  export EDITOR="code --wait"
else
  export EDITOR="nvim"
fi
export VISUAL="$EDITOR"
