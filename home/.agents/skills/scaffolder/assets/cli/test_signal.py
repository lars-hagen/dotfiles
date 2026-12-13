"""Signal CLI baseline tests (unittest, stdlib only)."""

from __future__ import annotations

import io
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path

from terminal import (
    Terminal,
    display_width,
    format_help,
    format_report,
    format_table,
    resolve_style,
    sanitize,
)
from logger import Logger


class FakeStream(io.StringIO):
    def __init__(self, tty=False):
        super().__init__()
        self._tty = tty

    def isatty(self):
        return self._tty


def make_term(tty_out=True, tty_err=True, tty_in=False, env=None, width=80):
    return Terminal(
        stdout=FakeStream(tty_out),
        stderr=FakeStream(tty_err),
        stdin=FakeStream(tty_in),
        env={} if env is None else dict(env),
        width=width,
    )


def unescape_tsv(cell):
    out, i = [], 0
    while i < len(cell):
        if cell[i] == "\\" and i + 1 < len(cell):
            nxt = cell[i + 1]
            out.append({"t": "\t", "r": "\r", "n": "\n", "\\": "\\"}.get(nxt, nxt))
            i += 2
        else:
            out.append(cell[i])
            i += 1
    return "".join(out)


SPEC = {
    "description": "Do things.",
    "usage": "tool [flags]",
    "sections": [{"title": "Flags", "rows": [{"label": "--json", "description": "print JSON output"}]}],
}


class TerminalRoutingTest(unittest.TestCase):
    def test_stream_routing_and_prefixes(self):
        t = make_term(tty_out=False, tty_err=False)
        t.result("hello")
        t.json({"a": 1})
        t.status("s")
        t.warning("w")
        t.error("e")
        self.assertIn("hello\n", t.stdout.getvalue())
        self.assertEqual(json.loads(t.stdout.getvalue().split("\n")[1]), {"a": 1})
        self.assertEqual(t.stderr.getvalue(), "s\nWarning: w\nError: e\n")

    def test_grouping_preserved(self):
        t = make_term()
        msg = "saved: app (env=prod, files=3)\nnext: run check"
        t.result(msg)
        self.assertIn(msg + "\n", t.stdout.getvalue())

    def test_json_compact_round_trip_no_ansi(self):
        t = make_term(env={"FORCE_COLOR": "1"})
        value = {"name": "æøå", "n": 3, "nested": {"x": [1, 2]}}
        t.json(value)
        self.assertEqual(json.loads(t.stdout.getvalue()), value)
        self.assertNotIn("\x1b[", t.stdout.getvalue())
        self.assertNotIn("\n\n", t.stdout.getvalue().strip())

    def test_sanitize_strips_ansi_controls(self):
        self.assertEqual(sanitize("\x1b[31mhi\x1b[0m\x07"), "hi")
        self.assertEqual(sanitize("a\nb\tc"), "a\nb\tc")

    def test_sanitize_strips_osc_sequences(self):
        self.assertEqual(sanitize("\x1b]0;window title\x07hi"), "hi")
        self.assertEqual(sanitize("\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\"), "link")


class StyleTest(unittest.TestCase):
    def test_tty_defaults(self):
        layout, color = resolve_style(True, {})
        self.assertTrue(layout and color)
        layout, color = resolve_style(False, {})
        self.assertFalse(layout or color)

    def test_no_color_wins_over_force(self):
        layout, color = resolve_style(True, {"NO_COLOR": "", "FORCE_COLOR": "1"})
        self.assertTrue(layout)
        self.assertFalse(color)

    def test_term_dumb_disables_color(self):
        layout, color = resolve_style(True, {"TERM": "dumb"})
        self.assertTrue(layout)
        self.assertFalse(color)

    def test_force_zero_disables_color_not_layout(self):
        layout, color = resolve_style(True, {"FORCE_COLOR": "0"})
        self.assertTrue(layout)
        self.assertFalse(color)

    def test_force_false_disables_color(self):
        for raw in ("false", "FALSE", "False"):
            layout, color = resolve_style(True, {"FORCE_COLOR": raw})
            self.assertTrue(layout)
            self.assertFalse(color, raw)

    def test_empty_force_falls_back_to_tty(self):
        layout, color = resolve_style(True, {"FORCE_COLOR": ""})
        self.assertTrue(layout and color)
        layout, color = resolve_style(False, {"FORCE_COLOR": ""})
        self.assertFalse(layout or color)

    def test_clicolor_force_enables_color(self):
        layout, color = resolve_style(False, {"CLICOLOR_FORCE": "1"})
        self.assertFalse(layout)
        self.assertTrue(color)

    def test_force_nonzero_enables_color_without_layout(self):
        layout, color = resolve_style(False, {"FORCE_COLOR": "1"})
        self.assertFalse(layout)
        self.assertTrue(color)

    def test_stdout_stderr_styled_separately(self):
        t2 = make_term(tty_out=True, tty_err=False)
        t2.result("x", tone="success")
        t2.status("y", tone="success")
        self.assertIn("\x1b[", t2.stdout.getvalue())
        self.assertNotIn("\x1b[", t2.stderr.getvalue())

    def test_no_prompts_in_pipes(self):
        t = make_term(tty_out=False, tty_err=False, tty_in=False)
        self.assertFalse(t.can_prompt)
        with self.assertRaises(ValueError):
            t.require_interactive()

    def test_width_detection_tty_columns_then_default(self):
        t = make_term(tty_out=True, env={"COLUMNS": "100"}, width=None)
        self.assertEqual(t.width, 100)
        t2 = make_term(tty_out=False, env={"COLUMNS": "100"}, width=None)
        self.assertEqual(t2.width, 80)


class HelpTest(unittest.TestCase):
    def test_alignment_and_wrap(self):
        spec = {
            "description": "Do things.",
            "usage": "tool [flags]",
            "sections": [{
                "title": "Flags",
                "rows": [
                    {"label": "--json", "description": "print JSON output"},
                    {"label": "--verbose", "description": "verbose logging output"},
                ],
            }],
        }
        text = format_help(spec, width=60, color=False)
        self.assertIn("USAGE\n  tool [flags]\n", text)
        self.assertIn("\nFlags\n", text)
        lines = [ln for ln in text.split("\n") if ln.strip().startswith("--")]
        self.assertEqual(len(lines), 2)
        self.assertTrue(all(ln.startswith("  ") for ln in lines))
        descs = ["print JSON output", "verbose logging output"]
        cols = [display_width(ln[: ln.find(d)]) for ln, d in zip(lines, descs)]
        self.assertEqual(cols[0], cols[1])

    def test_narrow_wrap_and_long_label_own_line(self):
        spec = {
            "description": "D.",
            "usage": "tool",
            "sections": [{
                "title": "Flags",
                "rows": [{"label": "--a-very-long-flag-name", "description": "explains the flag in words that must wrap"}],
            }],
        }
        text = format_help(spec, width=30, color=False)
        self.assertIn("  --a-very-long-flag-name\n", text)
        for ln in text.split("\n"):
            self.assertLessEqual(display_width(ln), 30)
        self.assertIn("explains", text)

    def test_width8_long_label_wraps_without_overflow(self):
        spec = {
            "description": "D.",
            "usage": "tool",
            "sections": [{
                "title": "Flags",
                "rows": [{"label": "--a-very-long-flag-name", "description": "explains the flag"}],
            }],
        }
        text = format_help(spec, width=8, color=False)
        for ln in text.split("\n"):
            self.assertLessEqual(display_width(ln), 8)
        self.assertIn("--a", text)

    def test_color_paints_usage_and_labels(self):
        text = format_help(SPEC, width=60, color=True)
        self.assertIn("\x1b[1mUSAGE\x1b[0m", text)
        self.assertIn("\x1b[36m", text)


class ReportTableTest(unittest.TestCase):
    def test_report_alignment(self):
        rows = [{"label": "ok", "value": "yes"}, {"label": "uptime", "value": "long"}]
        text = format_report("Title", rows, width=60, color=False)
        lines = text.split("\n")
        self.assertEqual(lines[0], "Title")
        body = [ln for ln in lines[1:] if ln.strip()]
        self.assertEqual(len(body), 2)
        self.assertTrue(all(ln.startswith("  ") for ln in body))
        cols = [display_width(ln[: ln.find(v)]) for ln, v in zip(body, ("yes", "long"))]
        self.assertEqual(cols[0], cols[1])

    def test_report_narrow_adapts(self):
        rows = [{"label": "status", "value": "saved ok with a fairly long value here"}]
        text = format_report("Title", rows, width=24, color=False)
        self.assertIn("status", text)
        self.assertIn("saved", text)
        for ln in text.split("\n"):
            self.assertLessEqual(display_width(ln), 24)

    def test_report_multiline_value_preserves_lines(self):
        rows = [{"label": "notes", "value": "line one\nline two"}]
        text = format_report("T", rows, width=60, color=False)
        first = text.find("line one")
        second = text.find("line two")
        self.assertGreaterEqual(first, 0)
        self.assertGreater(second, first)

    def test_table_fits_heading_bold_data_tone(self):
        t = make_term(tty_out=True)
        cols = [{"label": "name"}, {"label": "value", "tone": "accent"}]
        t.table(cols, [["a", "b"]])
        out = t.stdout.getvalue()
        header, data = out.split("\n")[:2]
        self.assertIn("\x1b[1m", header)
        self.assertNotIn("\x1b[36m", header)
        self.assertIn("\x1b[36m", data)

    def test_table_narrow_fallback_never_truncates(self):
        cols = [{"label": "name"}, {"label": "value"}]
        rows = [["alpha", "a very long value that cannot fit in a narrow table"]]
        text = format_table(cols, rows, width=24, color=False, plain=False)
        self.assertIn("name", text)
        self.assertIn("alpha", text)
        self.assertIn("cannot fit", text)
        for ln in text.split("\n"):
            self.assertLessEqual(display_width(ln), 24)

    def test_table_multiline_cell_falls_back(self):
        cols = [{"label": "a"}, {"label": "b"}]
        text = format_table(cols, [["x\ny", "z"]], width=80, color=False, plain=False)
        self.assertLess(text.find("x"), text.find("y"))
        self.assertIn("z", text)

    def test_tsv_lossless_escaping(self):
        cols = [{"label": "a"}, {"label": "b"}]
        cell = "x\\y\tz\nw\rv"
        text = format_table(cols, [[cell, "plain"]], width=80, color=False, plain=True)
        lines = text.split("\n")
        self.assertEqual(lines[0], "a\tb")
        parts = lines[1].split("\t")
        self.assertEqual(unescape_tsv(parts[0]), cell)
        self.assertEqual(unescape_tsv(parts[1]), "plain")

    def test_piped_table_is_tsv(self):
        t = make_term(tty_out=False, width=100)
        cols = [{"label": "a"}, {"label": "b"}]
        t.table(cols, [["1", "2"]])
        self.assertEqual(t.stdout.getvalue(), "a\tb\n1\t2\n")

    def test_forced_color_keeps_plain_table_uncolored(self):
        t = make_term(tty_out=False, env={"FORCE_COLOR": "1"})
        cols = [{"label": "a"}, {"label": "b"}]
        t.table(cols, [["1", "2"]])
        self.assertEqual(t.stdout.getvalue(), "a\tb\n1\t2\n")


class WidthTest(unittest.TestCase):
    def test_unicode_width_basics(self):
        self.assertEqual(display_width("a"), 1)
        self.assertEqual(display_width("é"), 1)
        self.assertEqual(display_width("あ"), 2)


class LoggerTest(unittest.TestCase):
    def test_info_warn_error_visible_debug_hidden(self):
        t = make_term()
        log = Logger(terminal=t)
        log.info("ev", context={"k": "v"})
        log.warning("ev2")
        log.error("ev3")
        log.debug("hidden")
        err = t.stderr.getvalue()
        self.assertIn('ev (k="v")', err)
        self.assertIn("Warning: ev2", err)
        self.assertIn("Error: ev3", err)
        self.assertNotIn("hidden", err)

    def test_json_scalar_console_details(self):
        t = make_term()
        log = Logger(terminal=t)
        log.info("ev", context={"s": "x", "b": True, "n": None})
        self.assertIn('ev (s="x", b=true, n=null)', t.stderr.getvalue())

    def test_debug_verbose_and_file_capture(self):
        with tempfile.TemporaryDirectory() as d:
            p = str(Path(d) / "app.log")
            t = make_term()
            log = Logger(terminal=t, verbose=True, log_file=p)
            log.debug("dbg", context={"k": 1}, message="hello")
            log.close()
            self.assertIn("Debug: hello (k=1)", t.stderr.getvalue())
            record = json.loads(Path(p).read_text(encoding="utf-8").strip())
            self.assertEqual(record["level"], "debug")
            self.assertEqual(record["context"], {"k": 1})

    def test_debug_captured_to_file_when_quiet(self):
        with tempfile.TemporaryDirectory() as d:
            p = str(Path(d) / "q.log")
            t = make_term()
            log = Logger(terminal=t, verbose=False, log_file=p)
            log.debug("quiet-dbg", context={"k": 1})
            log.close()
            self.assertNotIn("quiet-dbg", t.stderr.getvalue())
            record = json.loads(Path(p).read_text(encoding="utf-8").strip())
            self.assertEqual(record["level"], "debug")
            self.assertEqual(record["event"], "quiet-dbg")

    def test_default_message_includes_context_nonverbose(self):
        t = make_term()
        log = Logger(terminal=t, log_file=None)
        log.info("saved", context={"n": 2})
        self.assertIn("saved (n=2)", t.stderr.getvalue())

    def test_invalid_context_rejected(self):
        log = Logger(terminal=make_term())
        with self.assertRaises((TypeError, ValueError)):
            log.info("ev", context={"obj": {"nested": 1}})
        for bad in (float("nan"), float("inf"), float("-inf")):
            with self.assertRaises((TypeError, ValueError)):
                log.info("ev", context={"f": bad})

    def test_child_correlation_and_scope(self):
        with tempfile.TemporaryDirectory() as d:
            p = str(Path(d) / "x.log")
            log = Logger(terminal=make_term(), verbose=True, log_file=p)
            kid = log.child("worker")
            grand = kid.child("job")
            self.assertEqual(log.run_id, kid.run_id)
            self.assertEqual(grand.scope, "worker:job")
            grand.info("done")
            log.close()
            record = json.loads(Path(p).read_text(encoding="utf-8").strip().split("\n")[-1])
            self.assertEqual(record["run_id"], log.run_id)
            self.assertEqual(record["scope"], "worker:job")

    def test_shared_close_without_file(self):
        log = Logger(terminal=make_term())
        kid = log.child("w")
        log.close()
        with self.assertRaises(ValueError):
            kid.info("x")
        log2 = Logger(terminal=make_term())
        kid2 = log2.child("w")
        kid2.close()
        with self.assertRaises(ValueError):
            log2.info("x")

    def test_rotation_append_and_limits(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "r.log"
            log = Logger(terminal=make_term(), log_file=str(p), max_bytes=200)
            log.info("first", context={"k": "x"})
            size_before = p.stat().st_size
            self.assertGreater(size_before, 0)
            log.info("second event with more text here")
            log.close()
            backup = Path(str(p) + ".1")
            self.assertTrue(backup.exists())
            self.assertTrue(p.exists())
            # append existing
            log2 = Logger(terminal=make_term(), log_file=str(p), max_bytes=10_000)
            log2.info("third")
            log2.close()
            self.assertEqual(len(p.read_text(encoding="utf-8").strip().split("\n")), 2 - 1 + 1)
            with self.assertRaises(ValueError):
                Logger(terminal=make_term(), max_bytes=0)
            tiny = Logger(terminal=make_term(), log_file=str(Path(d) / "t.log"), max_bytes=10)
            with self.assertRaises(ValueError):
                tiny.info("x" * 100)
            tiny.close()

    def test_writable_path_errors_and_close(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(OSError):
                Logger(terminal=make_term(), log_file=str(Path(d)))
            log = Logger(terminal=make_term())
            log.close()
            log.close()
            with self.assertRaises(ValueError):
                log.info("x")

    def test_write_after_file_close_fails_clearly(self):
        with tempfile.TemporaryDirectory() as d:
            p = str(Path(d) / "c.log")
            log = Logger(terminal=make_term(), log_file=p)
            log.close()
            with self.assertRaises(ValueError):
                log.info("x")

    def test_new_file_mode_0600(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "sub" / "n.log"
            log = Logger(terminal=make_term(), log_file=str(p))
            log.info("hi")
            log.close()
            mode = stat.S_IMODE(p.stat().st_mode)
            self.assertEqual(mode, 0o600)
            self.assertEqual(os.stat(p).st_mode & 0o077, 0)


if __name__ == "__main__":
    unittest.main()
