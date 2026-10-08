"""Compact borderless signal CLI output (standard library only).

Style: no automatic borders, dots, icons, or banners. Meaning comes from explicit
semantic tones (normal, heading, accent, success, warning, error, muted)
plus deliberate parentheses/colon/newline grouping, which is preserved
verbatim in message text.

Unicode width limitation: display_width() handles combining marks and East
Asian wide characters via stdlib unicodedata. It does not implement an
emoji grapheme-cluster library, so multi-codepoint emoji sequences are
measured per codepoint, not per grapheme.
"""

from __future__ import annotations

import json
import os
import re
import sys
import unicodedata
from typing import NamedTuple


TONES = ("normal", "heading", "accent", "success", "warning", "error", "muted")

_CODES = {
    "normal": "",
    "heading": "\x1b[1m",
    "accent": "\x1b[36m",
    "success": "\x1b[32m",
    "warning": "\x1b[33m",
    "error": "\x1b[31m",
    "muted": "\x1b[2m",
}
_RESET = "\x1b[0m"

# CSI (SGR/colors/cursor), OSC (titles/hyperlinks), and single ESC codes.
_ANSI_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\([0-9A-Z]|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]")
# Controls stripped from human text; tab (\x09) and newline (\x0a) survive.
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]")
# Controls stripped before TSV escaping; tab, LF, and CR survive for escaping.
_TSV_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]")


class Style(NamedTuple):
    layout: bool
    color: bool


def resolve_style(is_tty, env=None):
    """Return Style(layout, color).

    Layout follows the output TTY only; forced color never forces layout.
    NO_COLOR presence (any value) or TERM=dumb disables color. Otherwise
    FORCE_COLOR (else CLICOLOR_FORCE) when nonempty decides: "0"/"false"
    disables, anything else enables. Empty/missing force falls back to TTY.
    """
    if env is None:
        env = os.environ
    layout = bool(is_tty)
    if "NO_COLOR" in env or env.get("TERM") == "dumb":
        return Style(layout, False)
    if "FORCE_COLOR" in env:
        force = env.get("FORCE_COLOR")
    elif "CLICOLOR_FORCE" in env:
        force = env.get("CLICOLOR_FORCE")
    else:
        return Style(layout, layout)
    text = "" if force is None else str(force)
    if text == "":
        return Style(layout, layout)
    if text == "0" or text.lower() == "false":
        return Style(layout, False)
    return Style(layout, True)


def _check_tone(tone):
    if tone not in _CODES:
        raise ValueError("unknown tone: %r (expected one of %s)" % (tone, ", ".join(TONES)))


def _paint(text, tone, color):
    _check_tone(tone)
    if not color or tone == "normal":
        return text
    return _CODES[tone] + text + _RESET


def sanitize(text):
    """Strip ANSI/VT sequences and controls; newlines and tabs survive."""
    return _CONTROL_RE.sub("", _ANSI_RE.sub("", str(text)))


def _tsv_clean(text):
    """Strip ANSI/VT sequences; CR, LF, and tab survive for TSV escaping."""
    return _TSV_CONTROL_RE.sub("", _ANSI_RE.sub("", str(text)))


def display_width(text):
    """Visible width: combining marks 0, East Asian W/F 2, else 1."""
    total = 0
    for ch in _ANSI_RE.sub("", str(text)):
        if ch in ("\n", "\r"):
            continue
        if ch == "\t":
            total += 8
            continue
        if unicodedata.combining(ch):
            continue
        if unicodedata.category(ch) == "Mn":
            continue
        total += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return total


def _pad(text, width):
    return str(text) + " " * max(0, width - display_width(text))


def _split_long_word(word, limit):
    parts, cur, cur_w = [], "", 0
    for ch in word:
        w = display_width(ch)
        if cur_w + w > limit and cur:
            parts.append(cur)
            cur, cur_w = "", 0
        cur += ch
        cur_w += w
    if cur:
        parts.append(cur)
    return parts or [word]


def _wrap_text(text, width):
    """Greedy word wrap preserving newline structure; hard-splits long words."""
    width = max(1, int(width))
    out = []
    for para in sanitize(text).split("\n"):
        tokens = re.findall(r"\s+|\S+", para)
        if not tokens:
            out.append("")
            continue
        cur, cur_w = "", 0
        for token in tokens:
            chunks = [token] if display_width(token) <= width else _split_long_word(token, width)
            for chunk in chunks:
                w = display_width(chunk)
                if not cur:
                    cur, cur_w = chunk, w
                elif cur_w + w <= width:
                    cur += chunk
                    cur_w += w
                else:
                    out.append(cur)
                    cur, cur_w = chunk, w
        out.append(cur)
    return out


def _escape_tsv_cell(value):
    s = _tsv_clean(value)
    return s.replace("\\", "\\\\").replace("\t", "\\t").replace("\r", "\\r").replace("\n", "\\n")


def _aligned_rows(rows, width, color, is_help):
    """Two-space indented label/value rows; narrow widths stack the value."""
    items = list(rows)
    if not items:
        return []
    labels = [sanitize(str(r.get("label", ""))) for r in items]
    values = [str(r.get("value", "")) for r in items]
    tones = []
    for r in items:
        tone = r.get("tone", "normal")
        _check_tone(tone)
        tones.append(tone)
    label_tone = "accent" if is_help else "normal"
    label_width = max(display_width(v) for v in labels)
    if label_width + 4 > (width * 6) // 10:
        out = []
        for label, value, tone in zip(labels, values, tones):
            for line in _wrap_text(label, max(1, width - 2)):
                out.append("  " + _paint(line, label_tone, color))
            for line in _wrap_text(value, max(1, width - 4)):
                out.append("    " + _paint(line, tone, color))
        return out
    indent = label_width + 4
    out = []
    for label, value, tone in zip(labels, values, tones):
        padded = label + " " * (label_width - display_width(label))
        lines = _wrap_text(value, max(1, width - indent))
        for i, line in enumerate(lines):
            head = "  " + _paint(padded, label_tone, color) + "  " if i == 0 else " " * indent
            out.append(head + _paint(line, tone, color))
    return out


def format_help(spec, width=80, color=False):
    """Format {description, usage, sections?} as compact borderless help."""
    width = max(8, int(width))
    if not isinstance(spec, dict):
        raise ValueError("help spec must be a dict")
    if not isinstance(spec.get("description"), str) or not isinstance(spec.get("usage"), str):
        raise ValueError("help spec needs str 'description' and 'usage'")
    sections = ["\n".join(_wrap_text(spec["description"], width))]
    usage = [_paint("USAGE", "heading", color)]
    for line in _wrap_text(spec["usage"], max(1, width - 2)):
        usage.append("  " + _paint(line, "accent", color))
    sections.append("\n".join(usage))
    for section in spec.get("sections", []) or []:
        rows = section.get("rows", [])
        if not rows:
            continue
        block = [_paint(sanitize(str(section.get("title", ""))), "heading", color)]
        block.extend(
            _aligned_rows(
                [{"label": r.get("label", ""), "value": r.get("description", "")} for r in rows],
                width,
                color,
                True,
            )
        )
        sections.append("\n".join(block))
    return "\n\n".join(s for s in sections if s) + "\n"


def format_report(title, rows, width=80, color=False):
    """Format [{label, value, tone?}] as aligned two-space indented rows."""
    width = max(8, int(width))
    parts = []
    if title:
        parts.extend(_paint(line, "heading", color) for line in _wrap_text(str(title), width))
    parts.extend(_aligned_rows(rows, width, color, False))
    return "\n".join(parts) + "\n"


def format_table(columns, rows, width=80, color=False, plain=False):
    """Aligned columns when they fit; per-record labelled rows otherwise."""
    width = max(8, int(width))
    if not columns or not isinstance(columns, list):
        raise ValueError("columns must be a non-empty list")
    labels = []
    tones = []
    for col in columns:
        if not isinstance(col, dict) or not isinstance(col.get("label"), str):
            raise ValueError("each column needs a str 'label'")
        tone = col.get("tone", "normal")
        _check_tone(tone)
        labels.append(sanitize(col["label"]))
        tones.append(tone)
    for row in rows:
        if len(row) != len(labels):
            raise ValueError("row width %d != %d columns" % (len(row), len(labels)))
    if plain:
        lines = ["\t".join(_escape_tsv_cell(col.get("label", "")) for col in columns)]
        for row in rows:
            lines.append("\t".join(_escape_tsv_cell(c) for c in row))
        return "\n".join(lines) + "\n"
    data = [[sanitize(str(c)) for c in row] for row in rows]
    widths = list(display_width(v) for v in labels)
    for cells in data:
        for i, cell in enumerate(cells):
            widths[i] = max(widths[i], display_width(cell))
    flat = labels + [c for cells in data for c in cells]
    if sum(widths) + 2 * (len(labels) - 1) > width or any("\n" in v or "\t" in v for v in flat):
        blocks = []
        for cells in data:
            rec = [{"label": labels[i], "value": cells[i], "tone": tones[i]} for i in range(len(labels))]
            blocks.append("\n".join(_aligned_rows(rec, width, color, False)))
        return "\n\n".join(blocks) + "\n"
    lines = []
    for row_index, cells in enumerate([labels] + data):
        parts = []
        for i, cell in enumerate(cells):
            tone = "heading" if row_index == 0 else tones[i]
            if i == len(labels) - 1:
                parts.append(_paint(cell, tone, color))
            else:
                parts.append(_paint(_pad(cell, widths[i]), tone, color))
        lines.append("  ".join(parts))
    return "\n".join(lines) + "\n"


def _is_tty(stream):
    try:
        return bool(stream.isatty())
    except (AttributeError, ValueError, OSError):
        return False


def _detect_width(stream, env):
    """TTY width from the stream itself, else COLUMNS, else 80."""
    cols = None
    try:
        cols = os.get_terminal_size(stream.fileno()).columns
    except (AttributeError, ValueError, OSError):
        cols = None
    if isinstance(cols, int) and cols > 0:
        return cols
    try:
        num = int(str(env.get("COLUMNS", "")).strip())
    except (TypeError, ValueError, AttributeError):
        return 80
    return num if num > 0 else 80


class Terminal:
    """Stream-injectable compact terminal writer."""

    def __init__(self, stdout=None, stderr=None, stdin=None, env=None, width=None):
        self.stdout = sys.stdout if stdout is None else stdout
        self.stderr = sys.stderr if stderr is None else stderr
        self.stdin = sys.stdin if stdin is None else stdin
        self.env = dict(os.environ) if env is None else dict(env)
        if width is None:
            width = _detect_width(self.stdout, self.env) if _is_tty(self.stdout) else 80
        try:
            width = int(width)
        except (TypeError, ValueError):
            width = 80
        if width <= 0:
            width = 80
        self.width = width
        stdout_style = resolve_style(_is_tty(self.stdout), self.env)
        stderr_style = resolve_style(_is_tty(self.stderr), self.env)
        self._stdout_layout = stdout_style.layout
        self._stdout_color = stdout_style.color
        self._stderr_layout = stderr_style.layout
        self._stderr_color = stderr_style.color

    @property
    def can_prompt(self):
        """True only when stdin, stdout, and stderr are all TTYs."""
        return _is_tty(self.stdin) and _is_tty(self.stdout) and _is_tty(self.stderr)

    def require_interactive(self):
        """Raise an actionable error when prompting is unavailable."""
        if not self.can_prompt:
            raise ValueError(
                "Interactive input unavailable: stdin, stdout, and stderr must "
                "all be TTYs. Run in a terminal or provide input via pipes/flags."
            )

    def _out(self, text):
        self.stdout.write(text.rstrip("\n") + "\n")
        self.stdout.flush()

    def _err(self, text):
        self.stderr.write(text.rstrip("\n") + "\n")
        self.stderr.flush()

    def result(self, message, tone="normal"):
        self._out(_paint(sanitize(message), tone, self._stdout_color))

    def json(self, value):
        self.stdout.write(json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n")
        self.stdout.flush()

    def status(self, message, tone="normal"):
        self._err(_paint(sanitize(message), tone, self._stderr_color))

    def warning(self, message):
        self._err(_paint("Warning: " + sanitize(message), "warning", self._stderr_color))

    def error(self, message):
        self._err(_paint("Error: " + sanitize(message), "error", self._stderr_color))

    def help(self, spec):  # noqa: A003 - public API name is intentional
        self.stdout.write(format_help(spec, width=self.width, color=self._stdout_color))
        self.stdout.flush()

    def report(self, title, rows):
        self.stdout.write(format_report(title, rows, width=self.width, color=self._stdout_color))
        self.stdout.flush()

    def table(self, columns, rows):
        text = format_table(
            columns, rows, width=self.width, color=self._stdout_color, plain=not self._stdout_layout
        )
        self.stdout.write(text)
        self.stdout.flush()
