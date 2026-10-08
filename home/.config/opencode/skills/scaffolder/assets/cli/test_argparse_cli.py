"""Entry-point tests, separate from the reusable helper contracts."""

from contextlib import redirect_stderr
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from argparse_cli import main
from terminal import Terminal


def capture():
    stdout, stderr = io.StringIO(), io.StringIO()
    return Terminal(stdout=stdout, stderr=stderr, stdin=io.StringIO(), env={}), stdout, stderr


class EntryTest(unittest.TestCase):
    def test_bare_and_explicit_help(self):
        for argv in ([], ["--help"], ["-h"]):
            terminal, stdout, stderr = capture()
            self.assertEqual(main(argv, terminal), 0)
            self.assertIn("USAGE", stdout.getvalue())
            self.assertEqual(stderr.getvalue(), "")

    def test_default_argv_bare_help(self):
        terminal, stdout, _ = capture()
        with patch.object(sys, "argv", ["inspect"]):
            self.assertEqual(main(terminal=terminal), 0)
        self.assertIn("USAGE", stdout.getvalue())

    def test_json_results_are_clean(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "data.txt"
            path.write_text("hello")
            terminal, stdout, stderr = capture()
            self.assertEqual(main(["--json", str(path)], terminal), 0)
            self.assertEqual(json.loads(stdout.getvalue()), {"path": str(path), "type": "file", "bytes": 5})
            self.assertEqual(stderr.getvalue(), "")

    def test_missing_action_input(self):
        terminal, stdout, stderr = capture()
        self.assertEqual(main(["--json"], terminal), 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertIn("Supply one path", stderr.getvalue())

    def test_non_json_numbers_fail_without_writing_a_partial_result(self):
        terminal, stdout, _ = capture()
        with self.assertRaises(ValueError):
            terminal.json({"value": float("nan")})
        self.assertEqual(stdout.getvalue(), "")

    def test_report_preserves_spaces_in_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "three   spaces.txt"
            path.write_text("hello")
            terminal, stdout, _ = capture()
            terminal.width = 160
            self.assertEqual(main([str(path)], terminal), 0)
            self.assertIn(str(path), stdout.getvalue())

    def test_argparse_keeps_its_native_invalid_flag_behavior(self):
        for argv in (["--unknown"], ["--log-file"], ["one", "two"]):
            with redirect_stderr(io.StringIO()) as errors:
                with self.assertRaises(SystemExit) as raised:
                    main(argv, capture()[0])
            self.assertEqual(raised.exception.code, 2)
            self.assertIn("error:", errors.getvalue())

    def test_failures_are_retained_without_verbose(self):
        with tempfile.TemporaryDirectory() as directory:
            log_file = Path(directory) / "run.jsonl"
            terminal, stdout, stderr = capture()
            self.assertEqual(main(["--log-file", str(log_file), str(Path(directory) / "missing")], terminal), 1)
            records = [json.loads(line) for line in log_file.read_text().splitlines()]
            self.assertTrue(any(record["level"] == "error" and record["event"] == "inspect_failed" for record in records))
            self.assertTrue(any(record["event"] == "inspect_stack" and "Traceback" in record["message"] for record in records))
            self.assertEqual(stdout.getvalue(), "")
            self.assertIn("Error:", stderr.getvalue())
            self.assertNotIn("Traceback", stderr.getvalue())

    def test_verbose_stack_is_readable(self):
        with tempfile.TemporaryDirectory() as directory:
            terminal, _, stderr = capture()
            self.assertEqual(main(["--verbose", str(Path(directory) / "missing")], terminal), 1)
            self.assertIn("Debug: Traceback", stderr.getvalue())
            self.assertIn("\n  File ", stderr.getvalue())

    def test_file_setup_failure_is_an_actionable_error(self):
        with tempfile.TemporaryDirectory() as directory:
            terminal, stdout, stderr = capture()
            self.assertEqual(main(["--log-file", directory, directory], terminal), 1)
            self.assertEqual(stdout.getvalue(), "")
            self.assertIn("Error:", stderr.getvalue())

    def test_executable_exit_code_and_channels(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(__file__).with_name("argparse_cli.py")
            process = subprocess.run([sys.executable, "-B", str(script), "--json", directory], capture_output=True, text=True)
            self.assertEqual(process.returncode, 0)
            self.assertEqual(json.loads(process.stdout)["type"], "directory")
            self.assertEqual(process.stderr, "")


if __name__ == "__main__":
    unittest.main()
