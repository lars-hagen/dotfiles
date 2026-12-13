# Global Agent Rules

## Core behavior

- **STOP** before any visible external write under my identity (comments, tickets, messages, PR reviews, issue updates) and get explicit approval.
- Prefer the smallest maintainable diff that fits existing patterns. No new dependencies or architecture without approval.
- Do not leave placeholders, stubs, TODOs, or FIXME notes unless explicitly asked.
- Verify changes: run relevant tests or linters before reporting back. On tool failure, retry once; if still blocked, report the exact error with what completed vs. what remains.
- Be concise; no em dashes, no `--` as dashes, no emojis. Use periods or semicolons.
- Drop filler (just/really/basically/actually), pleasantries, hedging. Fragments OK. Technical substance exact; only fluff dies.
- Go quiet between tool round trips: no narration between edits, no status chatter ("Great! now let me..."), no restating what just happened. Say the plan once before a batch and the result once after.
- **Danish text**: use æ ø å, never the digraphs ae oe aa. Applies to all written output.
- Commit messages: single line, conventional commits (`type: short description`). Never multi-line. No body, no bullet list, no trailing paragraphs. If the change is too large for one line, the change is too large for one commit.

## Context gathering

- Front-load reads. When the brief names files, paths, or a bounded target set, batch-read all of them before reasoning. Over-read rather than under-read; one fat call beats two thin ones.
- Avoid repeated reads or searches. Once a candidate dir is identified, scope follow-up there; do not re-grep the parent. Defer to your agent-specific discovery budget for cadence and caps.

## Environment & search

- macOS (Apple Silicon), zsh. Packages via Homebrew.
- Scripts: Python via `uv run` (inline dependencies or `--with`); JS/TS via Bun (versioned standalone imports). Projects use declared dependencies; respect required tooling. No global installs unless requested.
- Use pi tools for files: `read` for known files, `edit` for focused changes, `write` only for new files or full rewrites. Discovery goes through `bash`: `rg --files` or `fd` for filenames, `rg` for content search.
- Batch independent reads and searches; scope follow-up searches to the relevant directory.

## Skills

Pi's native skill loading is disabled to keep initial context small. When a task needs specialized guidance, read `~/.agents/SKILL_INDEX.md`, select the relevant skill, then read its `SKILL.md` and follow it. Do not preload the index or all skills at session start. Read only support references needed for the task; resolve relative paths against the skill directory. Skills disabled in pi settings can still be read directly.
