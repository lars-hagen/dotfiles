# rich-click 1.9 — `rich_config` keys

Pass any of these in the dict: `@click.rich_config({"key": value, ...})`.
A dict **merges** with the theme and with the parent group's config. You only list what you change.
Keys not listed here exist too. Every key is the lowercase form of a `rich_click.rich_click.UPPER_CASE` global.

## The keys you will actually use

```python
@click.rich_config(
    {
        # --- look ---
        "theme": "nord-modern",                 # {palette}-{format}, see SKILL.md
        "text_markup": "rich",                  # "rich" | "markdown" | "ansi" (default) | None
        "text_emojis": True,                    # :rocket: -> 🚀 (with rich/markdown markup)
        "max_width": 100,                       # cap help width on wide terminals
        "width": None,                          # force a fixed width

        # --- extra text ---
        "header_text": "[bold magenta]mytool[/] v1.0",   # above Usage
        "footer_text": "[dim]https://example.com[/]",    # at the very bottom
        "errors_suggestion": "Try [bold]mytool --help[/].",  # under usage errors
        "errors_epilogue": "[dim]Report bugs at https://example.com/issues[/]",

        # --- layout ---
        "commands_before_options": True,        # list commands above options in groups
        "show_arguments": True,                 # show an Arguments panel
        "group_arguments_options": False,       # True = arguments inside the Options panel
        "default_panels_first": False,          # True = default Options/Commands before custom panels
        "use_click_short_help": False,          # True = click's truncated first-sentence help
        "helptext_show_aliases": True,          # show "Aliases: d, ship" under a command's help

        # --- panel titles ---
        "options_panel_title": "Options",
        "commands_panel_title": "Commands",
        "arguments_panel_title": "Arguments",
        "errors_panel_title": "Error",

        # --- columns in the options table ---
        # values: "required", "opt_short", "opt_long", "opt_all", "metavar", "help"
        "options_table_column_types": ["required", "opt_short", "opt_long", "metavar", "help"],
        # what goes into the help column, in order:
        # "help", "required", "default", "envvar", "metavar", "range", "deprecated"
        "options_table_help_sections": ["help", "deprecated", "envvar", "default", "required"],

        # --- individual colors (Rich style strings) — override the theme ---
        "style_option": "bold cyan",
        "style_switch": "bold green",
        "style_argument": "bold cyan",
        "style_command": "bold magenta",
        "style_metavar": "yellow",
        "style_usage": "bold yellow",
        "style_helptext": "dim",
        "style_option_default": "dim cyan",
        "style_option_envvar": "dim yellow",
        "style_options_panel_border": "bright_black",
        "style_commands_panel_border": "bright_black",
        "style_errors_panel_border": "red",
        "style_options_panel_box": "ROUNDED",   # Rich box name: ROUNDED, SIMPLE, HEAVY, DOUBLE, MINIMAL, SQUARE, ASCII
        "style_commands_panel_box": "ROUNDED",
        "style_options_table_row_styles": ["", "dim"],   # zebra stripes

        # --- terminal ---
        "color_system": "auto",                 # "auto" | "standard" | "256" | "truecolor" | None
        "force_terminal": None,                 # True = colors even when piped (CI)
        "enable_theme_env_var": True,           # allow RICH_CLICK_THEME to override
    }
)
```

## Panel decorator arguments

```python
@click.option_panel(
    "Network",                                  # title (also the name used in panel="Network")
    options=["--host", "--port"],               # optional: members (else use panel="Network" on options)
    help="Connection settings.",                # text under the title
    help_style="dim",
    title_style="bold cyan",
    column_types=["opt_all", "metavar", "help"],  # same values as options_table_column_types
    panel_styles={"border_style": "cyan"},      # passed to rich.panel.Panel
    table_styles={"row_styles": ["", "dim"]},   # passed to rich.table.Table
)
@click.command_panel("Users", commands=["create", "delete"], help="Manage users.")
```

## Global style (no decorator)

Same keys, uppercase, set once before the CLI runs. Useful when you have many commands in many files:

```python
import rich_click as click

click.rich_click.THEME = "dracula-modern"
click.rich_click.TEXT_MARKUP = "rich"
click.rich_click.MAX_WIDTH = 100
```

## Config object instead of a dict

`click.RichHelpConfiguration(...)` takes the same keys as keyword arguments, but it starts from the
defaults and does **not** merge with the parent. Prefer the dict.

```python
@click.rich_config(click.RichHelpConfiguration(theme="star-nu", text_markup="rich"))
```

## End-user overrides (no code)

```bash
RICH_CLICK_THEME=forest-robo mytool --help
RICH_CLICK_THEME='{"theme": "red1-nu", "commands_before_options": true}' mytool --help
```
