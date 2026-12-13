---
disable-model-invocation: true
name: uv-python
description: >-
  Write, run and package Python with uv (Astral) instead of pip/venv/poetry: single-file scripts with
  inline dependencies (PEP 723, `uv run script.py`, `#!/usr/bin/env -S uv run --script`), projects with
  `uv init --package` + `uv add`, console-script CLIs, dev tools (ruff, pytest), `uvx`, `uv tool install`,
  and Python version management. Use for ANY Python code you write or run, and whenever the user mentions
  uv, uvx, pip, venv, requirements.txt, pyproject.toml, or installing/running a Python CLI.
---

# Python with uv

Use **uv** for everything Python. Never `pip install`, `python -m venv`, `source .venv/bin/activate`,
or `requirements.txt`. uv creates the virtualenv, installs Python if it's missing, and locks versions.
Check it's installed: `uv --version`. If not: `curl -LsSf https://astral.sh/uv/install.sh | sh` (or `brew install uv`).

## Decide: script or project?

| Situation | Use |
|-----------|-----|
| one file, a demo, a tool you run yourself, anything under ~500 lines | **Single-file script** (below) |
| several modules, tests, needs a `mytool` command after install, will be published | **Project** (`uv init --package`) |

---

## A. Single-file script (PEP 723): the default

Dependencies live in a comment block at the top of the file. `uv run` reads it, builds a cached env, and runs the script.

```python
# /// script
# requires-python = ">=3.10"
# dependencies = [
#     "rich-click>=1.9,<2",
#     "terminaltexteffects>=0.15,<0.16",
#     "pyfiglet>=1.0",
# ]
# ///
import rich_click as click


@click.command()
@click.rich_config({"theme": "nord-modern"})
@click.argument("name", default="World")
def main(name: str) -> None:
    """Say hello."""
    click.echo(f"Hello, {name}!")


if __name__ == "__main__":
    main()
```

```bash
uv run app.py                 # installs deps the first time, then runs
uv run app.py --help          # any arguments are passed to the script
uv run app.py Alice
```

Rules for the block (it's strict):
- First line exactly `# /// script`, last line exactly `# ///`. Every line in between starts with `# `.
- It must be TOML: strings in double quotes, list items separated by commas.
- Use the **PyPI name** (`"pyfiglet"`, `"terminaltexteffects"`, `"rich-click"`), not the import name (`rich_click`).
- The standard library (`sys`, `time`, `json`, `pathlib`, ...) is never listed.

Commands that edit the block for you:
```bash
uv init --script app.py --python 3.12        # new script with an empty block
uv add --script app.py 'rich-click>=1.9'     # add a dependency to the block
uv remove --script app.py pyfiglet
uv lock --script app.py                      # optional: writes app.py.lock for exact reproducibility
```

### Make the script directly executable (`./app.py`)

Put this shebang as the **very first line**, above the `# /// script` block:
```python
#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["rich-click>=1.9,<2"]
# ///
```
then `chmod +x app.py && ./app.py`. Copy it to a folder on your `PATH` (e.g. `~/.local/bin/app`) to use it as a command anywhere.

### One-off runs without a block
```bash
uv run --with rich --with pyfiglet python -c "import pyfiglet; print(pyfiglet.figlet_format('hi'))"
uv run --python 3.13 app.py                  # choose the Python version
```

---

## B. Project (a real CLI package with a `mytool` command)

```bash
uv init --package mytool          # creates src/ layout + [project.scripts] + build backend
cd mytool
uv add 'rich-click>=1.9,<2' 'terminaltexteffects>=0.15,<0.16' pyfiglet
uv add --dev ruff pytest
```

This creates:
```
mytool/
├── .python-version
├── pyproject.toml
├── README.md
└── src/mytool/__init__.py
```

Add these two files:

`src/mytool/cli.py`
```python
import rich_click as click


@click.group()
@click.rich_config({"theme": "nord-modern"})
@click.version_option(package_name="mytool")
def cli() -> None:
    """mytool does things."""


@cli.command()
def hello() -> None:
    """Say hello."""
    click.echo("Hello!")
```

`src/mytool/__main__.py` (makes `python -m mytool` work)
```python
from mytool.cli import cli

cli()
```

Then point the command at the CLI in **`pyproject.toml`**. Change the generated `mytool = "mytool:main"` to:
```toml
[project.scripts]
mytool = "mytool.cli:cli"
```

The resulting `pyproject.toml` looks like this (versions will differ):
```toml
[project]
name = "mytool"
version = "0.1.0"
description = "Add your description here"
readme = "README.md"
requires-python = ">=3.13"
dependencies = [
    "pyfiglet>=1.0.4",
    "rich-click>=1.9.9",
    "terminaltexteffects>=0.15.0",
]

[project.scripts]
mytool = "mytool.cli:cli"

[build-system]
requires = ["uv_build>=0.12.21,<0.13.0"]
build-backend = "uv_build"

[dependency-groups]
dev = [
    "pytest>=9.1.1",
    "ruff>=0.16.10",
]
```

Daily commands (run them from the project folder; uv syncs `.venv` automatically):
```bash
uv run mytool hello           # run your CLI
uv run python -m mytool       # same thing via __main__.py
uv run pytest                 # tests
uv run ruff check --fix       # lint
uv run ruff format            # format
uv add httpx                  # add a dependency (updates pyproject.toml + uv.lock)
uv remove httpx
uv sync                       # install exactly what uv.lock says
uv lock --upgrade             # upgrade all dependencies
uv tool install -e .          # put `mytool` on your PATH, live-editable
uv build                      # make dist/*.whl and dist/*.tar.gz
uv publish                    # upload to PyPI (needs a token)
```
Commit `uv.lock` and `.python-version`. Don't commit `.venv/`; the generated `.gitignore` already handles it.

`uv init --app myapp` (no `--package`) gives a flat `main.py` with no build system. Use `--package` whenever you want a command name.

---

## C. Running tools without installing (`uvx`)

```bash
uvx ruff check .                                       # = uv tool run ruff check .
uvx --from terminaltexteffects tte beams <<< "Hello"   # when the command name ≠ package name
uvx --from 'rich-click>=1.9,<2' rich-click --themes
uvx --with flask --from rich-click rich-click flask --help   # extra packages next to the tool
uv tool install ruff                                   # install permanently on PATH
uv tool list
uv tool upgrade --all
```

## D. Python versions

```bash
uv python install 3.13        # download a Python
uv python list                # what's available / installed
uv python pin 3.12            # writes .python-version for this folder
uv run --python 3.12 app.py
```
uv downloads the needed Python automatically, so you rarely need to do this by hand.

---

## Common mistakes

| Wrong | Right |
|-------|-------|
| `pip install rich-click` | `uv add rich-click` (project) or put it in the `# /// script` block |
| `python app.py` | `uv run app.py` |
| `python -m venv .venv && source .venv/bin/activate` | nothing. `uv run` handles the env |
| `requirements.txt` | the `# /// script` block or `pyproject.toml` |
| `# dependencies = ['rich_click']` | `# dependencies = ["rich-click"]` (PyPI name, double quotes) |
| `# dependencies = ["rich-click" "pyfiglet"]` | commas: `["rich-click", "pyfiglet"]` |
| block not at the top / missing `# ///` | first lines of the file (only a shebang may come before) |
| `#!/usr/bin/env uv run` | `#!/usr/bin/env -S uv run --script` |
| `mytool = "mytool.cli"` | `mytool = "mytool.cli:cli"` (`module:function`) |
| `uv pip install ...` in a project | `uv add ...` |
| `uvx tte` | `uvx --from terminaltexteffects tte` |
| unpinned `"terminaltexteffects"` | `"terminaltexteffects>=0.15,<0.16"` (0.16 will have breaking changes) |

## Related skills

- `rich-click`: pretty `--help` and full stylish CLI app template (Recipe 3)
- `terminal-text-effects`: animated banners and splash screens
