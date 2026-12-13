# T3 Code's embedded terminal ignores theme palettes, so push the Argonaut
# palette via OSC escapes, only inside T3 Code and only to a terminal.
if [[ -o interactive && -t 1 && "$__CFBundleIdentifier" == com.t3tools.t3code* ]]; then
  () {
    local -a pal=(232323 ff000f 8ce10b ffb900 008df8 6d43a6 00d8eb ffffff
                  7a7f93 ff2740 abe15b ffd242 0092ff 9a5feb 67fff0 ffffff)
    local i
    for i in {0..15}; do printf '\e]4;%d;#%s\a' $i ${pal[i+1]}; done
    printf '\e]10;#ffffff\a\e]12;#ffffff\a'
  }
fi
