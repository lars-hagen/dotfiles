# dotfiles

macOS shell, terminal and coding-agent configuration. `install.sh` symlinks everything
under `home/` into `$HOME`; anything it replaces moves to `~/.dotfiles-backup/<timestamp>/`.

```sh
git clone https://github.com/lars-hagen/dotfiles.git ~/dotfiles
~/dotfiles/install.sh            # link configs; safe to re-run
~/dotfiles/install.sh --brew     # also brew bundle
~/dotfiles/install.sh --macos    # also apply scripts/macos.sh
exec zsh
```

## Layout

```
home/
  .zshenv .zprofile .zshrc   PATH and env, login, interactive (modules in .config/zsh/)
  .gitconfig                 shared git settings; identity in ~/.gitconfig.local
  .config/
    zsh/                     options history completion prompt plugins fzf aliases functions title t3 agent-guards
    ghostty/config           shared by Ghostty and cmux
    cmux/ git/ opencode/ mcp-funnel/
  .agents/
    AGENTS.md                base instructions for every agent
    instructions/            per-harness layers: claude-code.md codex.md t3.md
    SKILL_INDEX.md           one line per skill; agents read it on demand
    skills/                  the single skill tree
  .claude/ .claude-ant/      CLAUDE.md imports the layers; settings.json
  .pi/agent/                 AGENTS.md, settings.json, extensions/
  .t3/                       T3 Code settings, keybindings, service.env
vendor/fzf-tab               vendored plugin
scripts/                     macOS defaults and helpers
```

## Agent instructions and skills

Instructions are layered once in `~/.agents` and assembled per agent:

| Agent | How it loads the layers |
| --- | --- |
| Claude Code | `~/.claude/CLAUDE.md` imports `AGENTS.md`, `claude-code.md`, `t3.md` |
| Codex | `install.sh` builds `~/.codex/AGENTS.md` from `AGENTS.md`, `codex.md`, `t3.md` |
| OpenCode | `install.sh` builds `~/.config/opencode/AGENTS.md` from `AGENTS.md`, `t3.md` |
| Pi | `~/.pi/agent/AGENTS.md` points at `~/.agents/SKILL_INDEX.md` |

Skills live in `~/.agents/skills` and are linked into each Claude home. To keep the
startup context small, skills are not preloaded: SKILL.md frontmatter sets
`disable-model-invocation: true`, and `install.sh` writes per-skill `enabled = false`
entries into `~/.codex/config.toml` and `~/.codex-slim/config.toml` and the Pi
`settings.json` skills list. Agents read `SKILL_INDEX.md`, then the one `SKILL.md`
they need. Re-run `install.sh` after adding a skill or editing a layer.

`cux` is also linked to `~/.local/bin/cux`.

## Local, untracked files

| File | Holds |
| --- | --- |
| `~/.zshenv.local` | API keys and tokens (mode 600) |
| `~/.zshrc.local` | machine-specific interactive additions |
| `~/.gitconfig.local` | git identity, `safe.directory`, per-org `includeIf` |

Agent auth, sessions, `opencode.json` and Codex `config.toml` stay in their own homes.
