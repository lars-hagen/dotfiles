#!/usr/bin/env bash
# Interactive tuner for Ghostty font thickness in cmux (libghostty).
# Owns a managed block in config.ghostty and reloads cmux via Cmd+Shift+,.
# In 'linear' mode the font-thicken lines are physically removed so the
# baseline is a pure linear reference.
#
# Keys:
#   k / + / =   thicker (+step)
#   j / - / _   thinner (-step)
#   K           +1 (fine)
#   J           -1 (fine)
#   t           toggle: linear baseline (reference) <-> thicken mode
#   n           toggle blend native <-> linear-corrected (keeps thickening)
#   s           change step size
#   r           force reload
#   q           quit
set -euo pipefail

CFG="${GHOSTTY_CFG:-$HOME/Library/Application Support/com.cmuxterm.app/config.ghostty}"
STATE="$HOME/.config/cmux/.ghostty-thicken-state"
BEGIN="# >>> ghostty-thicken (managed by ghostty-thicken.sh) >>>"
END="# <<< ghostty-thicken <<<"
STEP=10

[ -f "$CFG" ] || { echo "config not found: $CFG" >&2; exit 1; }
grep -qF "$BEGIN" "$CFG" || { echo "managed block missing in $CFG" >&2; exit 1; }

# Rewrite the body between the markers. $1 is the block body (without markers).
write_block() {
  local body="$1"
  BODY="$body" awk -v b="$BEGIN" -v e="$END" '
    index($0,b){print; body=ENVIRON["BODY"]; printf "%s", body; if (body !~ /\n$/) print ""; skip=1; next}
    index($0,e){skip=0; print; next}
    skip{next}
    {print}
  ' "$CFG" > "$CFG.tmp" && mv "$CFG.tmp" "$CFG"
}

reload() {
  osascript -e 'tell application "System Events" to keystroke "," using {command down, shift down}' 2>/dev/null \
    || echo "(reload keystroke failed; press Cmd+Shift+, yourself)"
}

clamp() { (( $1 < 0 )) && echo 0 || { (( $1 > 255 )) && echo 255 || echo "$1"; }; }

# Restore remembered strength; else read it from the block; else default.
STRENGTH="$( [ -f "$STATE" ] && cat "$STATE" 2>/dev/null || true )"
[ -n "${STRENGTH:-}" ] || STRENGTH="$(/usr/bin/sed -nE 's|^font-thicken-strength[[:space:]]*=[[:space:]]*([0-9]+).*|\1|p' "$CFG" | tail -n1)"
STRENGTH="${STRENGTH:-150}"

# Current mode/blend from the block's alpha-blending value.
# MODE: linear (pure baseline) | thick (thicken on, blend = BLEND).
BLEND="linear-corrected"
case "$(/usr/bin/sed -nE 's|^alpha-blending[[:space:]]*=[[:space:]]*(.*)$|\1|p' "$CFG" | tail -n1)" in
  linear) MODE="linear" ;;
  native) MODE="thick"; BLEND="native" ;;
  *)      MODE="thick"; BLEND="linear-corrected" ;;
esac

apply() {
  if [ "$MODE" = "linear" ]; then
    write_block $'alpha-blending = linear\n'
  else
    write_block "$(printf 'alpha-blending = %s\nfont-thicken = true\nfont-thicken-strength = %s\n' "$BLEND" "$STRENGTH")"
  fi
  echo "$STRENGTH" > "$STATE"
  reload
}

draw() {
  clear
  echo "Ghostty thickness tuner  ($CFG)"
  echo
  if [ "$MODE" = "linear" ]; then
    echo "  MODE:     linear  (baseline reference; thicken lines removed)"
  else
    echo "  MODE:     thick   (alpha-blending=$BLEND + font-thicken)"
  fi
  echo "  STRENGTH: $STRENGTH / 255      STEP: $STEP"
  echo
  echo "  k/+ thicker   j/- thinner   K +1   J -1"
  echo "  t linear baseline   n native<->linear-corrected   s step   r reload   q quit"
}

nudge() { STRENGTH="$(clamp $(( STRENGTH + $1 )) )"; MODE="thick"; apply; }

apply   # sync file to current state on launch
while true; do
  draw
  IFS= read -rsn1 key || break
  case "$key" in
    k|+|=) nudge "$STEP" ;;
    j|-|_) nudge "-$STEP" ;;
    K)     nudge 1 ;;
    J)     nudge -1 ;;
    t)     [ "$MODE" = "linear" ] && MODE="thick" || MODE="linear"; apply ;;
    n)     [ "$BLEND" = "native" ] && BLEND="linear-corrected" || BLEND="native"; MODE="thick"; apply ;;
    s)     printf '\nstep> '; read -r s; [[ "$s" =~ ^[0-9]+$ ]] && STEP="$s" ;;
    r)     reload ;;
    q|$'\e') clear; echo "current: mode=$MODE strength=$STRENGTH"; break ;;
  esac
done
