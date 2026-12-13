# run -n 5 cmd args…  — run a command N times
run() {
  local n=1
  [[ "$1" == "-n" ]] && { n="$2"; shift 2 }
  repeat $n "$@"
}

# Write a throwaway script in nvim, then run it if it isn't empty.
temp_script() {
  local f="${TMPDIR:-/tmp}/script.sh"
  nvim "$f"
  if [[ -s "$f" ]]; then chmod +x "$f" && "$f"; else echo "Script was empty. Nothing to run."; fi
}

# Print the cwd and a tree of it, ready to paste into an issue.
treegithub() {
  echo "pwd"; pwd
  echo "tree -a -I '.git' -L 8"; tree -a -I '.git' -L 8
}

# cmux's pi wrapper injects `-e <ext>` before args, which breaks pi subcommands.
pi() {
  case "$1" in
    config|install|remove|uninstall|update|list|auth|mcp) CMUX_PI_HOOKS_DISABLED=1 command pi "$@" ;;
    *) command pi "$@" ;;
  esac
}
