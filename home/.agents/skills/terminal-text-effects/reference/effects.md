# TTE 0.15 — every effect, every setting (copy-paste ready)

Generated from the installed `terminaltexteffects==0.15.0` package. Every block below
was executed and works. Each value shown is the **default**: change only what you need.

## Imports you may need for the values below

```python
from terminaltexteffects import Color, Gradient, easing
from terminaltexteffects.utils.argutils import CharacterGroup
```

## Value types (get these right or it crashes)

| Kind of setting            | Write it like this                                   |
|----------------------------|------------------------------------------------------|
| one color                  | `Color("ff00ff")` (hex without `#`)                  |
| several colors             | `(Color("ff00ff"), Color("00ffff"))`                 |
| ONE color in a tuple       | `(Color("ff00ff"),)`  ← trailing comma               |
| `*_gradient_direction`     | `Gradient.Direction.HORIZONTAL` / `VERTICAL` / `DIAGONAL` / `RADIAL` |
| `*_gradient_steps`         | `12` or `(6, 12)`                                    |
| symbols                    | `("*", "+", ".")` tuple of 1-char strings            |
| `*_range`                  | `(min, max)` tuple                                   |
| easing (`*_easing`, `*_ease`) | `easing.out_bounce` (function, NOT a string)     |
| direction strings          | exactly one of the `Allowed:` strings                |

**Easing functions:** `easing.linear` and `in_` / `out_` / `in_out_` + one of
`sine quad cubic quart quint expo circ back elastic bounce`
→ e.g. `easing.in_out_back`, `easing.out_elastic`, `easing.out_bounce`.

**CharacterGroup members:** `COLUMN_LEFT_TO_RIGHT`, `COLUMN_RIGHT_TO_LEFT`,
`ROW_TOP_TO_BOTTOM`, `ROW_BOTTOM_TO_TOP`, `DIAGONAL_TOP_LEFT_TO_BOTTOM_RIGHT`,
`DIAGONAL_BOTTOM_LEFT_TO_TOP_RIGHT`, `DIAGONAL_TOP_RIGHT_TO_BOTTOM_LEFT`,
`DIAGONAL_BOTTOM_RIGHT_TO_TOP_LEFT`, `CENTER_TO_OUTSIDE`, `OUTSIDE_TO_CENTER`
→ e.g. `CharacterGroup.CENTER_TO_OUTSIDE`.

## Terminal settings (shared by all effects)

```python
effect.terminal_config.frame_rate = 60                # higher = faster playback, 0 = unlimited
effect.terminal_config.canvas_width = -1              # -1 = text size, 0 = full terminal width
effect.terminal_config.canvas_height = -1             # -1 = text size, 0 = full terminal height
effect.terminal_config.anchor_canvas = "sw"           # sw s se e ne n nw w c
effect.terminal_config.anchor_text = "sw"             # where text sits inside the canvas; "c" = centered
effect.terminal_config.wrap_text = False
effect.terminal_config.xterm_colors = False           # True = 256-color mode for old terminals
effect.terminal_config.no_color = False
effect.terminal_config.existing_color_handling = "ignore"  # "always" / "dynamic" keep ANSI colors already in the text
effect.terminal_config.tab_width = 4
effect.terminal_config.ignore_terminal_dimensions = False
effect.terminal_config.reuse_canvas = False           # True = draw over the previous effect's area
effect.terminal_config.no_eol = False
effect.terminal_config.no_restore_cursor = False
```

## Effects (alphabetical)

### Beams  (`tte beams`)
Creates beams which travel over the canvas illuminating the characters.
```python
from terminaltexteffects.effects.effect_beams import Beams
effect = Beams(text)
# Symbols to use for the beam effect when moving along a row. Symbols are used in sequence to create an animation.
effect.effect_config.beam_row_symbols = ('▂', '▁', '_')
# Symbols to use for the beam effect when moving along a column. Symbols are used in sequence to create an animation.
effect.effect_config.beam_column_symbols = ('▌', '▍', '▎', '▏')
# Number of frames to wait before adding the next group of beams. Beams are added in groups of size random(1, 5).
effect.effect_config.beam_delay = 6
# Speed range of the beam when moving along a row.
effect.effect_config.beam_row_speed_range = (15, 60)
# Speed range of the beam when moving along a column.
effect.effect_config.beam_column_speed_range = (9, 15)
# colors for the beam, a gradient will be created between the colors.
effect.effect_config.beam_gradient_stops = (Color("ffffff"), Color("00D1FF"), Color("8A008A"))
# numbers for the of gradient steps to use. More steps will create a smoother and longer gradient animation. Steps are paired with the colors in final-gradient-stops.
effect.effect_config.beam_gradient_steps = (2, 6)
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.beam_gradient_frames = 2
# colors for the wipe gradient.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("ffffff"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.final_gradient_frames = 4
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
# Speed of the final wipe as measured in diagonal groups activated per frame.
effect.effect_config.final_wipe_speed = 3
```
### BinaryPath  (`tte binarypath`)
Decode characters into their binary form. Characters travel to their input coordinate, moving at right angles.
```python
from terminaltexteffects.effects.effect_binarypath import BinaryPath
effect = BinaryPath(text)
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("00d500"), Color("007500"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.RADIAL
# colors for the binary characters. Character color is randomly assigned from this list.
effect.effect_config.binary_colors = (Color("044E29"), Color("157e38"), Color("45bf55"), Color("95ed87"))
# Speed of the binary groups as they travel around the terminal.
effect.effect_config.movement_speed = 1
# Maximum number of binary groups that are active at any given time as a percentage of the total number of binary groups. Lower this to improve performance.
effect.effect_config.active_binary_groups = 0.08
```
### Blackhole  (`tte blackhole`)
Creates a blackhole in a starfield, consumes the stars, explodes the input data back into position.
```python
from terminaltexteffects.effects.effect_blackhole import Blackhole
effect = Blackhole(text)
# Color for the stars that comprise the blackhole border.
effect.effect_config.blackhole_color = Color("ffffff")
# List of colors from which character colors will be chosen and applied after the explosion, but before the cooldown to final color.
effect.effect_config.star_colors = (Color("ffcc0d"), Color("ff7326"), Color("ff194d"), Color("bf2669"), Color("702a8c"), Color("049dbf"))
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("ffffff"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 9
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.DIAGONAL
```
### BouncyBalls  (`tte bouncyballs`)
Characters fall from the top of the canvas as bouncy balls before settling into place.
```python
from terminaltexteffects.effects.effect_bouncyballs import BouncyBalls
effect = BouncyBalls(text)
# Tuple of colors from which ball colors will be randomly selected. If no colors are provided, the colors are random.
effect.effect_config.ball_colors = (Color("d1f4a5"), Color("96e2a4"), Color("5acda9"))
# Tuple of symbols to use for the balls.
effect.effect_config.ball_symbols = ('*', 'o', 'O', '0', '.')
# Number of frames between ball drops, increase to reduce ball drop rate.
effect.effect_config.ball_delay = 4
# Movement speed of the characters.
effect.effect_config.movement_speed = 0.45
# Easing function to use for character movement. Any easing function (see top of file).
effect.effect_config.movement_easing = easing.out_bounce
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("f8ffae"), Color("43c6ac"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.DIAGONAL
```
### Bubbles  (`tte bubbles`)
Forms bubbles with the characters. Bubbles float down and pop.
```python
from terminaltexteffects.effects.effect_bubbles import Bubbles
effect = Bubbles(text)
# If set, the bubbles will be colored with a rotating rainbow gradient.
effect.effect_config.rainbow = False
# colors for the bubbles. Ignored if --no-rainbow is left as default False.
effect.effect_config.bubble_colors = (Color("d33aff"), Color("7395c4"), Color("43c2a7"), Color("02ff7f"))
# Color for the spray emitted when a bubble pops.
effect.effect_config.pop_color = Color("ffffff")
# Speed of the floating bubbles.
effect.effect_config.bubble_speed = 0.5
# Number of frames between bubbles.
effect.effect_config.bubble_delay = 20
# Condition for a bubble to pop. 'row' will pop the bubble when it reaches the the lowest row for which a character in the bubble originates. 'bottom' will pop the bubble at the bottom row of the terminal. 'anywhere' will pop the bubble randomly, or at the bottom of the terminal. Allowed: 'row', 'bottom', 'anywhere'.
effect.effect_config.pop_condition = 'row'
# Easing function to use for character movement after a bubble pops. Any easing function (see top of file).
effect.effect_config.movement_easing = easing.in_out_sine
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("d33aff"), Color("02ff7f"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.DIAGONAL
```
### Burn  (`tte burn`)
Characters are ignited and burn up the screen.
```python
from terminaltexteffects.effects.effect_burn import Burn
effect = Burn(text)
# Color of the characters before they start to burn.
effect.effect_config.starting_color = Color("837373")
# Colors transitioned through as the characters burn.
effect.effect_config.burn_colors = (Color("ffffff"), Color("fff75d"), Color("fe650d"), Color("8A003C"), Color("510100"))
# Chance a given character will produce smoke while burning. Use 0 for no smoke.
effect.effect_config.smoke_chance = 0.5
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("00c3ff"), Color("ffff1c"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### ColorShift  (`tte colorshift`)
Display a gradient that shifts colors across the terminal.
```python
from terminaltexteffects.effects.effect_colorshift import ColorShift
effect = ColorShift(text)
# colors for the gradient.
effect.effect_config.gradient_stops = (Color("e81416"), Color("ffa500"), Color("faeb36"), Color("79c314"), Color("487de7"), Color("4b369d"), Color("70369d"))
# Number of gradient steps to use. More steps will create a smoother gradient animation.
effect.effect_config.gradient_steps = 12
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.gradient_frames = 2
# Do not display the gradient as a wave.
effect.effect_config.no_travel = False
# Direction the gradient travels across the canvas.
effect.effect_config.travel_direction = Gradient.Direction.RADIAL
# Reverse the gradient travel direction.
effect.effect_config.reverse_travel_direction = False
# Do not loop the gradient. If not set, the gradient generation will loop the final gradient color back to the first gradient color.
effect.effect_config.no_loop = False
# Number of times to cycle the gradient.
effect.effect_config.cycles = 3
# Skip the final gradient.
effect.effect_config.skip_final_gradient = False
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("e81416"), Color("ffa500"), Color("faeb36"), Color("79c314"), Color("487de7"), Color("4b369d"), Color("70369d"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Crumble  (`tte crumble`)
Characters crumble into dust before being vacuumed up and reformed.
```python
from terminaltexteffects.effects.effect_crumble import Crumble
effect = Crumble(text)
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("5CE1FF"), Color("FF8C00"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.DIAGONAL
```
### Decrypt  (`tte decrypt`)
Movie style text decryption effect.
```python
from terminaltexteffects.effects.effect_decrypt import Decrypt
effect = Decrypt(text)
# Number of characters typed per keystroke.
effect.effect_config.typing_speed = 2
# colors for the ciphertext. Color will be randomly selected for each character.
effect.effect_config.ciphertext_colors = (Color("008000"), Color("00cb00"), Color("00ff00"))
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("eda000"),)
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### ErrorCorrect  (`tte errorcorrect`)
Swaps characters from an incorrect initial position to the correct position.
```python
from terminaltexteffects.effects.effect_errorcorrect import ErrorCorrect
effect = ErrorCorrect(text)
# Percent of characters that are in the wrong position. This is a float between 0 and 1.0. 0.2 means 20 percent of the characters will be in the wrong position.
effect.effect_config.error_pairs = 0.1
# Number of frames between swaps.
effect.effect_config.swap_delay = 6
# Color for the characters that are in the wrong position.
effect.effect_config.error_color = Color("e74c3c")
# Color for the characters once corrected, this is a gradient from error-color and fades to final-color.
effect.effect_config.correct_color = Color("45bf55")
# Speed of the characters while moving to the correct position.
effect.effect_config.movement_speed = 0.9
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Expand  (`tte expand`)
Characters expand from the center.
```python
from terminaltexteffects.effects.effect_expand import Expand
effect = Expand(text)
# Easing function to use for character movement. Any easing function (see top of file).
effect.effect_config.expand_easing = easing.in_out_quart
# Movement speed of the characters.
effect.effect_config.movement_speed = 0.35
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Fireworks  (`tte fireworks`)
Launches characters up the screen where they explode like fireworks and fall into place.
```python
from terminaltexteffects.effects.effect_fireworks import Fireworks
effect = Fireworks(text)
# If set, fireworks explode anywhere in the canvas. Otherwise, fireworks explode above highest settled row of text.
effect.effect_config.explode_anywhere = False
# Tuple of colors from which firework colors will be randomly selected.
effect.effect_config.firework_colors = (Color("88F7E2"), Color("44D492"), Color("F5EB67"), Color("FFA15C"), Color("FA233E"))
# Symbol to use for the firework shell.
effect.effect_config.firework_symbol = 'o'
# Percent of total characters in each firework shell.
effect.effect_config.firework_volume = 0.05
# Number of frames to wait between launching each firework shell. +/- 0-50 percent randomness is applied to this value.
effect.effect_config.launch_delay = 45
# Maximum distance from the firework shell origin to the explode waypoint as a percentage of the total canvas width.
effect.effect_config.explode_distance = 0.2
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.HORIZONTAL
```
### Highlight  (`tte highlight`)
Run a specular highlight across the text.
```python
from terminaltexteffects.effects.effect_highlight import Highlight
effect = Highlight(text)
# Brightness of the highlight color. Values less than 1 will darken the highlight color, while values greater than 1 will brighten the highlight color.
effect.effect_config.highlight_brightness = 1.75
# Direction the highlight will travel. Any CharacterGroup member (see top of file).
effect.effect_config.highlight_direction = CharacterGroup.DIAGONAL_BOTTOM_LEFT_TO_TOP_RIGHT
# Width of the highlight. n >= 1
effect.effect_config.highlight_width = 8
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### LaserEtch  (`tte laseretch`)
A laser etches characters onto the terminal.
```python
from terminaltexteffects.effects.effect_laseretch import LaserEtch
effect = LaserEtch(text)
# Pattern used to etch the text. Allowed: 'algorithm', 'column_left_to_right', 'column_right_to_left', 'row_top_to_bottom', 'row_bottom_to_top', 'diagonal_top_left_to_bottom_right', 'diagonal_bottom_left_to_top_right', 'diagonal_top_right_to_bottom_left', 'diagonal_bottom_right_to_top_left', 'center_to_outside', 'outside_to_center'.
effect.effect_config.etch_pattern = 'algorithm'
# Along with etch_delay, determines the speed at which the characters are etched onto the terminal. This value specifies the number of characters to etch simultaneously.
effect.effect_config.etch_speed = 1
# Along with etch_speed, determines the speed at which the characters are etched onto the terminal. This values specifies the number of frames to wait before etching the next set of characters.
effect.effect_config.etch_delay = 1
# colors for the gradient used to cool the characters after etching. If only one color is provided, the characters will be displayed in that color.
effect.effect_config.cool_gradient_stops = (Color("ffe680"), Color("ff7b00"))
# colors for the laser gradient. If only one color is provided, the characters will be displayed in that color.
effect.effect_config.laser_gradient_stops = (Color("ffffff"), Color("376cff"))
# colors for the spark cooling gradient. If only one color is provided, the characters will be displayed in that color.
effect.effect_config.spark_gradient_stops = (Color("ffffff"), Color("ffe680"), Color("ff7b00"), Color("1a0900"))
# Number of frames to display each spark cooling gradient step. Increase to slow down the rate of cooling.
effect.effect_config.spark_cooling_frames = 7
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("ffffff"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 8
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.final_gradient_frames = 4
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Matrix  (`tte matrix`)
Matrix digital rain effect.
```python
from terminaltexteffects.effects.effect_matrix import Matrix
effect = Matrix(text)
# Color for the bottom of the rain column.
effect.effect_config.highlight_color = Color("dbffdb")
# colors for the rain gradient. Colors are selected from the gradient randomly. If only one color is provided, the characters will be displayed in that color.
effect.effect_config.rain_color_gradient = (Color("92be92"), Color("185318"))
# symbols to use for the rain.
effect.effect_config.rain_symbols = ('2', '5', '9', '8', 'Z', '*', ')', ':', '.', '"', '=', '+', '-', '¦', '|', '_', 'ｦ', 'ｱ', 'ｳ', 'ｴ', 'ｵ', 'ｶ', 'ｷ', 'ｹ', 'ｺ', 'ｻ', 'ｼ', 'ｽ', 'ｾ', 'ｿ', 'ﾀ', 'ﾂ', 'ﾃ', 'ﾅ', 'ﾆ', 'ﾇ', 'ﾈ', 'ﾊ', 'ﾋ', 'ﾎ', 'ﾏ', 'ﾐ', 'ﾑ', 'ﾒ', 'ﾓ', 'ﾔ', 'ﾕ', 'ﾗ', 'ﾘ', 'ﾜ')
# Range for the speed of the falling rain as determined by the delay between rows. Actual delay is randomly selected from the range.
effect.effect_config.rain_fall_delay_range = (2, 15)
# Range of frames to wait between adding new rain columns.
effect.effect_config.rain_column_delay_range = (3, 9)
# Time, in seconds, to display the rain effect before transitioning to the input text.
effect.effect_config.rain_time = 15
# Chance of swapping a character's symbol on each tick.
effect.effect_config.symbol_swap_chance = 0.005
# Chance of swapping a character's color on each tick.
effect.effect_config.color_swap_chance = 0.001
# Number of frames to wait between resolving the next group of characters. This is used to adjust the speed of the final resolve phase.
effect.effect_config.resolve_delay = 3
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("92be92"), Color("336b33"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.final_gradient_frames = 3
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.RADIAL
```
### MiddleOut  (`tte middleout`)
Text expands in a single row or column in the middle of the canvas then out.
```python
from terminaltexteffects.effects.effect_middleout import MiddleOut
effect = MiddleOut(text)
# Color for the initial text in the center of the canvas.
effect.effect_config.starting_color = Color("ffffff")
# Direction the text will expand. Allowed: 'vertical', 'horizontal'.
effect.effect_config.expand_direction = 'vertical'
# Speed of the characters during the initial expansion of the center vertical/horiztonal line.
effect.effect_config.center_movement_speed = 0.6
# Speed of the characters during the final full expansion.
effect.effect_config.full_movement_speed = 0.6
# Easing function to use for initial expansion. Any easing function (see top of file).
effect.effect_config.center_easing = easing.in_out_sine
# Easing function to use for full expansion. Any easing function (see top of file).
effect.effect_config.full_easing = easing.in_out_sine
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### OrbittingVolley  (`tte orbittingvolley`)
Four launchers orbit the canvas firing volleys of characters inward to build the input text from the center out.
```python
from terminaltexteffects.effects.effect_orbittingvolley import OrbittingVolley
effect = OrbittingVolley(text)
# Symbol for the top launcher.
effect.effect_config.top_launcher_symbol = '█'
# Symbol for the right launcher.
effect.effect_config.right_launcher_symbol = '█'
# Symbol for the bottom launcher.
effect.effect_config.bottom_launcher_symbol = '█'
# Symbol for the left launcher.
effect.effect_config.left_launcher_symbol = '█'
# Orbitting speed of the launchers.
effect.effect_config.launcher_movement_speed = 0.8
# Speed of the launched characters.
effect.effect_config.character_movement_speed = 1.5
# Percent of total input characters each launcher will fire per volley. Lower limit of one character.
effect.effect_config.volley_size = 0.03
# Number of animation ticks to wait between volleys of characters.
effect.effect_config.launch_delay = 30
# Easing function to use for launched character movement. Any easing function (see top of file).
effect.effect_config.character_easing = easing.out_sine
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("FFA15C"), Color("44D492"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.RADIAL
```
### Overflow  (`tte overflow`)
Input text overflows and scrolls the terminal in a random order until eventually appearing ordered.
```python
from terminaltexteffects.effects.effect_overflow import Overflow
effect = Overflow(text)
# colors for the overflow gradient.
effect.effect_config.overflow_gradient_stops = (Color("f2ebc0"), Color("8dbfb3"), Color("f2ebc0"))
# Number of cycles to overflow the text.
effect.effect_config.overflow_cycles_range = (2, 4)
# Speed of the overflow effect.
effect.effect_config.overflow_speed = 3
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Pour  (`tte pour`)
Pours the characters back and forth from the top, bottom, left, or right.
```python
from terminaltexteffects.effects.effect_pour import Pour
effect = Pour(text)
# Direction the text will pour. Allowed: 'up', 'down', 'left', 'right'.
effect.effect_config.pour_direction = 'down'
# Number of characters poured in per tick. Increase to speed up the effect.
effect.effect_config.pour_speed = 2
# Movement speed range of the characters.
effect.effect_config.movement_speed_range = (0.4, 0.6)
# Number of frames to wait between each character in the pour effect. Increase to slow down effect and create a more defined back and forth motion.
effect.effect_config.gap = 1
# Color of the characters before the gradient starts.
effect.effect_config.starting_color = Color("ffffff")
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.final_gradient_frames = 6
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
# Easing function to use for character movement. Any easing function (see top of file).
effect.effect_config.movement_easing = easing.in_quad
```
### Print  (`tte print`)
Prints the input data one line at at time with a carriage return and line feed.
```python
from terminaltexteffects.effects.effect_print import Print
effect = Print(text)
# Speed of the print head when performing a carriage return.
effect.effect_config.print_head_return_speed = 1.5
# Speed of the print head when printing characters.
effect.effect_config.print_speed = 2
# Easing function to use for print head movement. Any easing function (see top of file).
effect.effect_config.print_head_easing = easing.in_out_quad
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("02b8bd"), Color("c1f0e3"), Color("00ffa0"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.DIAGONAL
```
### Rain  (`tte rain`)
Rain characters from the top of the canvas.
```python
from terminaltexteffects.effects.effect_rain import Rain
effect = Rain(text)
# List of colors for the rain drops. Colors are randomly chosen from the list.
effect.effect_config.rain_colors = (Color("00315C"), Color("004C8F"), Color("0075DB"), Color("3F91D9"), Color("78B9F2"), Color("9AC8F5"), Color("B8D8F8"), Color("E3EFFC"))
# Falling speed range of the rain drops.
effect.effect_config.movement_speed = (0.33, 0.57)
# Tuple of symbols to use for the rain drops. Symbols are randomly chosen from the list.
effect.effect_config.rain_symbols = ('o', '.', ',', '*', '|')
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("488bff"), Color("b2e7de"), Color("57eaf7"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.DIAGONAL
# Easing function to use for character movement. Any easing function (see top of file).
effect.effect_config.movement_easing = easing.in_quart
```
### RandomSequence  (`tte randomsequence`)
Prints the input data in a random sequence, one character at a time.
```python
from terminaltexteffects.effects.effect_random_sequence import RandomSequence
effect = RandomSequence(text)
# Speed of the animation as a percentage of the total number of characters to reveal in each tick.
effect.effect_config.speed = 0.007
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.final_gradient_frames = 8
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Rings  (`tte rings`)
Characters are dispersed and form into spinning rings.
```python
from terminaltexteffects.effects.effect_rings import Rings
effect = Rings(text)
# colors for the rings.
effect.effect_config.ring_colors = (Color("ab48ff"), Color("e7b2b2"), Color("fffebd"))
# Distance between rings as a percent of the smallest canvas dimension.
effect.effect_config.ring_gap = 0.1
# Number of frames for each cycle of the spin phase.
effect.effect_config.spin_duration = 200
# Range of speeds for the rotation of the rings. The speed is randomly selected from this range for each ring.
effect.effect_config.spin_speed = (0.25, 1.0)
# Number of frames spent in the dispersed state between spinning cycles.
effect.effect_config.disperse_duration = 200
# Number of times the animation will cycles between spinning rings and dispersed characters.
effect.effect_config.spin_disperse_cycles = 3
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("ab48ff"), Color("e7b2b2"), Color("fffebd"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Scattered  (`tte scattered`)
Text is scattered across the canvas and moves into position.
```python
from terminaltexteffects.effects.effect_scattered import Scattered
effect = Scattered(text)
# Movement speed of the characters.
effect.effect_config.movement_speed = 0.5
# Easing function to use for character movement. Any easing function (see top of file).
effect.effect_config.movement_easing = easing.in_out_back
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("ff9048"), Color("ab9dff"), Color("bdffea"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.final_gradient_frames = 9
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Slice  (`tte slice`)
Slices the input in half and slides it into place from opposite directions.
```python
from terminaltexteffects.effects.effect_slice import Slice
effect = Slice(text)
# Direction of the slice. Allowed: 'vertical', 'horizontal', 'diagonal'.
effect.effect_config.slice_direction = 'vertical'
# Movement speed of the characters.
effect.effect_config.movement_speed = 0.25
# Easing function to use for character movement. Any easing function (see top of file).
effect.effect_config.movement_easing = easing.in_out_expo
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.DIAGONAL
```
### Slide  (`tte slide`)
Slides characters into view from outside the terminal.
```python
from terminaltexteffects.effects.effect_slide import Slide
effect = Slide(text)
# Speed of the characters.
effect.effect_config.movement_speed = 0.8
# Direction to group characters. Allowed: 'row', 'column', 'diagonal'.
effect.effect_config.grouping = 'row'
# Number of frames to wait before adding the next group of characters. Increasing this value creates a more staggered effect.
effect.effect_config.gap = 2
# Reverse the direction of the characters.
effect.effect_config.reverse_direction = False
# Merge the character groups originating from either side of the terminal. (--reverse-direction is ignored when merging)
effect.effect_config.merge = False
# Easing function to use for character movement. Any easing function (see top of file).
effect.effect_config.movement_easing = easing.in_out_quad
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("833ab4"), Color("fd1d1d"), Color("fcb045"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.final_gradient_frames = 6
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Smoke  (`tte smoke`)
Smoke floods the canvas colorizing any characters it crosses.
```python
from terminaltexteffects.effects.effect_smoke import Smoke
effect = Smoke(text)
# Color of the text before being colorized by the smoke.
effect.effect_config.starting_color = Color("7A7A7A")
# Symbols to use for the smoke. Symbols are used in sequence to create an animation.
effect.effect_config.smoke_symbols = ('░', '▒', '▓', '▒', '░')
# colors for the smoke gradient. Smoke will transition through this gradient before moving through the final gradient stops.
effect.effect_config.smoke_gradient_stops = (Color("242424"), Color("FFFFFF"))
# If True, the entire canvas will be flooded. Otherwise the effect is limited to the text boundary.
effect.effect_config.use_whole_canvas = False
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = (12,)
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Spotlights  (`tte spotlights`)
Spotlights search the text area, illuminating characters, before converging in the center and expanding.
```python
from terminaltexteffects.effects.effect_spotlights import Spotlights
effect = Spotlights(text)
# Width of the beam of light as min(width, height) // n of the input text. Values less than 1 are raised to 1.
effect.effect_config.beam_width_ratio = 2.0
# Distance from the edge of the beam where the brightness begins to fall off, as a percentage of total beam width.
effect.effect_config.beam_falloff = 0.3
# Duration of the search phase, in frames, before the spotlights converge in the center.
effect.effect_config.search_duration = 550
# Range of speeds for the spotlights during the search phase. The speed is a random value between the two provided values.
effect.effect_config.search_speed_range = (0.35, 0.75)
# Number of spotlights to use.
effect.effect_config.spotlight_count = 3
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("ab48ff"), Color("e7b2b2"), Color("fffebd"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Spray  (`tte spray`)
Sprays the characters from a single point.
```python
from terminaltexteffects.effects.effect_spray import Spray
effect = Spray(text)
# Position for the spray origin. Allowed: 'n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw', 'center'.
effect.effect_config.spray_position = 'e'
# Number of characters to spray per tick as a percent of the total number of characters.
effect.effect_config.spray_volume = 0.005
# Movement speed range of the characters.
effect.effect_config.movement_speed_range = (0.6, 1.4)
# Easing function to use for character movement. Any easing function (see top of file).
effect.effect_config.movement_easing = easing.out_expo
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Swarm  (`tte swarm`)
Characters are grouped into swarms and move around the terminal before settling into position.
```python
from terminaltexteffects.effects.effect_swarm import Swarm
effect = Swarm(text)
# colors for the swarms
effect.effect_config.base_color = (Color("31a0d4"),)
# Color for the character flash. Characters flash when moving.
effect.effect_config.flash_color = Color("f2ea79")
# Percent of total characters in each swarm.
effect.effect_config.swarm_size = 0.1
# Percent of characters in a swarm that move as a group.
effect.effect_config.swarm_coordination = 0.8
# Range of the number of areas where characters will swarm.
effect.effect_config.swarm_area_count_range = (2, 4)
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("31b900"), Color("f0ff65"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.HORIZONTAL
```
### Sweep  (`tte sweep`)
Sweep across the canvas to reveal uncolored text, reverse sweep to color the text.
```python
from terminaltexteffects.effects.effect_sweep import Sweep
effect = Sweep(text)
# Tuple of symbols to use for the sweep shimmer.
effect.effect_config.sweep_symbols = ('█', '▓', '▒', '░')
# Direction of the first sweep, revealing uncolored characters. Any CharacterGroup member (see top of file).
effect.effect_config.first_sweep_direction = CharacterGroup.COLUMN_RIGHT_TO_LEFT
# Direction of the second sweep, coloring the characters. Any CharacterGroup member (see top of file).
effect.effect_config.second_sweep_direction = CharacterGroup.COLUMN_LEFT_TO_RIGHT
# colors for the character gradient (applied from bottom to top). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("ffffff"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 8
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### SynthGrid  (`tte synthgrid`)
Create a grid which fills with characters dissolving into the final text.
```python
from terminaltexteffects.effects.effect_synthgrid import SynthGrid
effect = SynthGrid(text)
# colors for the grid gradient.
effect.effect_config.grid_gradient_stops = (Color("CC00CC"), Color("ffffff"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.grid_gradient_steps = 12
# Direction of the gradient for the grid color.
effect.effect_config.grid_gradient_direction = Gradient.Direction.DIAGONAL
# colors for the text gradient.
effect.effect_config.text_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.text_gradient_steps = 12
# Direction of the gradient for the text color.
effect.effect_config.text_gradient_direction = Gradient.Direction.VERTICAL
# Symbol to use for grid row lines.
effect.effect_config.grid_row_symbol = '─'
# Symbol to use for grid column lines.
effect.effect_config.grid_column_symbol = '│'
# characters for the text generation animation.
effect.effect_config.text_generation_symbols = ('░', '▒', '▓')
# Maximum percentage of blocks to have active at any given time. For example, if set to 0.1, 10 percent of the blocks will be active at any given time.
effect.effect_config.max_active_blocks = 0.1
```
### Thunderstorm  (`tte thunderstorm`)
Create a thunderstorm in the terminal.
```python
from terminaltexteffects.effects.effect_thunderstorm import Thunderstorm
effect = Thunderstorm(text)
# Color for the lightning strike.
effect.effect_config.lightning_color = Color("68A3E8")
# Color for the text when glowing after a lightning strike.
effect.effect_config.glowing_text_color = Color("EF5411")
# Duration, in number of frames, for the glowing/cooling animation for post-lightning text glow.
effect.effect_config.text_glow_time = 6
# Symbols to use for the raindrops.
effect.effect_config.raindrop_symbols = ('\\', '.', ',')
# Symbols to use for the lightning impact sparks.
effect.effect_config.spark_symbols = ('*', '.', "'")
# Color for the spark glow after a lightning strike.
effect.effect_config.spark_glow_color = Color("ff4d00")
# Duration, in number of frames, for the cooling animation for post-lightning sparks.
effect.effect_config.spark_glow_time = 18
# Duration, in seconds, the storm will occur.
effect.effect_config.storm_time = 12
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = (12,)
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.final_gradient_frames = 3
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Unstable  (`tte unstable`)
Spawns characters jumbled, explodes them to the edge of the canvas, then reassembles them.
```python
from terminaltexteffects.effects.effect_unstable import Unstable
effect = Unstable(text)
# Color transitioned to as the characters become unstable.
effect.effect_config.unstable_color = Color("ff9200")
# Easing function to use for character movement during the explosion. Any easing function (see top of file).
effect.effect_config.explosion_ease = easing.out_expo
# Speed of characters during explosion.
effect.effect_config.explosion_speed = 1
# Easing function to use for character reassembly. Any easing function (see top of file).
effect.effect_config.reassembly_ease = easing.out_expo
# Speed of characters during reassembly.
effect.effect_config.reassembly_speed = 1
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("8A008A"), Color("00D1FF"), Color("FFFFFF"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### VHSTape  (`tte vhstape`)
Lines of characters glitch left and right and lose detail like an old VHS tape.
```python
from terminaltexteffects.effects.effect_vhstape import VHSTape
effect = VHSTape(text)
# colors for the characters when a single line is glitching. Colors are applied in order as an animation.
effect.effect_config.glitch_line_colors = (Color("ffffff"), Color("ff0000"), Color("00ff00"), Color("0000ff"), Color("ffffff"))
# colors for the characters in lines that are part of the glitch wave. Colors are applied in order as an animation.
effect.effect_config.glitch_wave_colors = (Color("ffffff"), Color("ff0000"), Color("00ff00"), Color("0000ff"), Color("ffffff"))
# colors for the characters during the noise phase.
effect.effect_config.noise_colors = (Color("1e1e1f"), Color("3c3b3d"), Color("6d6c70"), Color("a2a1a6"), Color("cbc9cf"), Color("ffffff"))
# Chance that a line will glitch on any given frame.
effect.effect_config.glitch_line_chance = 0.05
# Chance that all characters will experience noise on any given frame.
effect.effect_config.noise_chance = 0.004
# Total time, frames, that the glitching phase will last.
effect.effect_config.total_glitch_time = 600
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("ab48ff"), Color("e7b2b2"), Color("fffebd"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
### Waves  (`tte waves`)
Creates waves that travel across the terminal, leaving behind the characters.
```python
from terminaltexteffects.effects.effect_waves import Waves
effect = Waves(text)
# Symbols to use for the wave animation. Multi-character strings will be used in sequence to create an animation.
effect.effect_config.wave_symbols = ('▁', '▂', '▃', '▄', '▅', '▆', '▇', '█', '▇', '▆', '▅', '▄', '▃', '▂', '▁')
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.wave_gradient_stops = (Color("f0ff65"), Color("ffb102"), Color("31a0d4"), Color("ffb102"), Color("f0ff65"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.wave_gradient_steps = (6,)
# Number of waves to generate. n > 0.
effect.effect_config.wave_count = 7
# The number of frames for each step of the wave. Higher wave-lengths will create a slower wave.
effect.effect_config.wave_length = 2
# Direction of the wave. Allowed: 'column_left_to_right', 'column_right_to_left', 'row_top_to_bottom', 'row_bottom_to_top', 'center_to_outside', 'outside_to_center'.
effect.effect_config.wave_direction = 'column_left_to_right'
# Easing function to use for wave travel. Any easing function (see top of file).
effect.effect_config.wave_easing = easing.in_out_sine
# colors for the character gradient (applied across the canvas). If only one color is provided, the characters will be displayed in that color.
effect.effect_config.final_gradient_stops = (Color("ffb102"), Color("31a0d4"), Color("f0ff65"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.DIAGONAL
```
### Wipe  (`tte wipe`)
Performs a wipe across the terminal to reveal characters.
```python
from terminaltexteffects.effects.effect_wipe import Wipe
effect = Wipe(text)
# Direction the text will wipe. Any CharacterGroup member (see top of file).
effect.effect_config.wipe_direction = CharacterGroup.DIAGONAL_TOP_LEFT_TO_BOTTOM_RIGHT
# Number of frames to wait before adding the next character group. Increase, to slow down the effect.
effect.effect_config.wipe_delay = 0
# Easing function to use for the wipe effect. Any easing function (see top of file).
effect.effect_config.wipe_ease = easing.in_out_circ
# colors for the wipe gradient.
effect.effect_config.final_gradient_stops = (Color("833ab4"), Color("fd1d1d"), Color("fcb045"))
# the number of gradient steps to use. More steps will create a smoother and longer gradient animation.
effect.effect_config.final_gradient_steps = 12
# Number of frames to display each gradient step. Increase to slow down the gradient animation.
effect.effect_config.final_gradient_frames = 3
# Direction of the final gradient across the text.
effect.effect_config.final_gradient_direction = Gradient.Direction.VERTICAL
```
