# Signal

Vivid, compact, information-first. Every formatting choice clarifies a relationship; it is not a signature decoration. This is a CLI standard, not a terminal theme or a new runtime framework.

## Appearance

- Left-aligned, borderless layouts. Bold headings, readable spacing, aligned help and report labels.
- Terminal palette colors: cyan for commands/identifiers, green for success, yellow for warnings, red for errors. Dim secondary detail only while it remains readable. Never use color as the only indication of state.
- No automatic banners, boxes, gradients, icons, timestamps, or start/end ceremony. A command may use one when it solves a specific problem.
- No Nerd Font requirement. The user's terminal controls the exact palette and background.
- Explicit styling roles, not inferred meanings from words or string patterns.

## Command help and examples

For CLIs with subcommands, use the traditional top-level form `tool [OPTIONS] <COMMAND>` by default. Keep the available commands in a dedicated `COMMANDS` section and concrete invocations in `EXAMPLES`; do not repeat the entire command list inside the usage line. Where command-specific help exists, show its actual arguments, for example `tool check [OPTIONS] [IP]` or `tool rank [OPTIONS]`. Single-action tools should show their actual positional arguments instead of inventing a command layer.

When a usage choice is needed, alternatives MUST NOT contain spaces around `|` or padding immediately inside their grouping brackets. Write `<json|tsv>`, never `<json | tsv>`. Preserve real command/argument spaces, such as `check [IP]`. This rule applies to usage choices, not shell pipelines in executable examples.

Prefer a dedicated `EXAMPLES` section with copyable command lines in cyan and a short plain-language explanation underneath, indented two spaces farther. This stacked layout makes long commands easy to scan without pushing explanations into a distant column. Keep command and explanation together; wrap long lines without truncating them. Plain-text output preserves the same grouping without relying on color.

```text
EXAMPLES
  tool check
    Check the current connection
  tool rank --sort reports --max-ping 100 --top 20
    Fewest reports first among nearby relays
  tool rank --sort reports --top 20 --list Clean20 --apply
    Create a new list from the selected results
```

Choose examples from the tool's actual workflows: start with a useful basic command, then show filtering, output selection, and a consequential action when supported. Explain the outcome or prerequisite instead of paraphrasing each flag. State side effects such as creating a list. Keep examples as structured help data, using full invocations rather than prose containing scattered flags. Do not add commands or flags just to fill this section.

## Group information by meaning

```text
Build complete (18 modules, 820 KB, 1.3s)
Upload failed: permission denied for releases/app.zip
Retrying report.csv in 2s (attempt 2 of 3)

Cache
  Location   ~/.cache/tool
  Size       124 MB
  Entries    318

Configuration saved to ~/.config/tool/config.json
Run `tool doctor` to verify the connection.
```

Parentheses hold supporting details. A colon introduces an explanation. Aligned rows expose separate properties. A separate line distinguishes the next action. A middle dot is not a default delimiter, and parentheses are not a replacement delimiter for every case. Choose the structure, then the punctuation.

## Visibility

- Results go to stdout. Status, progress, warnings, retries, and errors go to stderr.
- Meaningful lifecycle events are visible by default. Event-shaped output is not automatically debug output. `sync_started` can be useful; choose a crafted sentence when it communicates more clearly.
- Default output explains what is happening, significant delays, consequential decisions, partial failure, and the outcome. Short read-only commands may need only their result.
- Individual items are visible when their identities matter. Aggregate repetitive bulk work; retain failures and useful detail in the file log. Rate-limit progress, not evidence.
- `--verbose` adds internal steps, timings, context, and stack traces. It does not unlock basic failure visibility.
- `--log-file <path>` retains all diagnostic levels regardless of terminal verbosity. Long-running/background and expensive operations retain bounded diagnostics by default; trivial foreground commands do not need automatic files.
- Stable diagnostic event names and run ids support investigation. Craft human messages at the call site. Do not build a global catalogue that converts events into prose.
- One operation should not print the same completion twice, once from the logger and once from the result printer. A status explains the work; a report gives its results.

## Terminal behavior

- Decide layout from the actual output stream's TTY status. Decide color separately. Forced color does not enable prompts, animation, or human table layouts in a pipe.
- `NO_COLOR` presence disables colors. `FORCE_COLOR=0` disables colors without disabling human layout. Each stream uses its own capability.
- Help stays aligned in plain text. Plain tables use escaped tab-separated fields; JSON is the structured interchange format. Never silently truncate piped data.
- Narrow terminals wrap descriptions or use labelled records instead of squeezing away important values. Bun measures terminal width with its built-ins. Python's standard-library width handling covers ordinary combining/wide text; complex emoji needs a proven width library if that becomes a real requirement.
- Flags first, prompts only for missing values. No interactive input in pipes or JSON mode. Cancellation is distinct from failure and must stop before durable writes.

## Scope

Use the same rules and small local helpers with Bun `parseArgs`, Citty, and Python `argparse`. No shared cross-language engine, theme configuration format, mandatory prompt dependency, or scaffold installer. Rare full-screen TUIs may borrow Signal's visual and wording rules, but their own library owns navigation, resize, raw mode, and cleanup.
