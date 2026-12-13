from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "search"


def response(grounded: bool, text: str = "answer") -> dict:
    metadata = (
        {
            "groundingChunks": [{"web": {"title": "Source", "uri": "https://example.test/source"}}],
            "groundingSupports": [{"segment": {"text": "supported"}, "groundingChunkIndices": [0]}],
            "webSearchQueries": ["literal query"],
        }
        if grounded
        else {}
    )
    return {
        "candidates": [
            {"content": {"parts": [{"text": text}]}, "groundingMetadata": metadata}
        ]
    }


class SearchTests(unittest.TestCase):
    def run_search(self, replies: list[dict], *args: str) -> tuple[subprocess.CompletedProcess[str], list[dict]]:
        received: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers["Content-Length"])
                received.append(json.loads(self.rfile.read(length)))
                payload = json.dumps(replies[len(received) - 1]).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_):
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        env = {
            **os.environ,
            "OPENCODE_CLIPROXY_API_KEY": "test-key",
            "CLIPROXY_BASE_URL": f"http://127.0.0.1:{server.server_port}",
        }
        try:
            proc = subprocess.run(
                [str(SCRIPT), *args], capture_output=True, text=True, env=env, timeout=10
            )
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)
        return proc, received

    def test_grounded_first_response(self):
        proc, requests = self.run_search([response(True)], "--timeout", "5", "find", "sources")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(requests), 1)
        self.assertIn("## Answer\nanswer", proc.stdout)
        self.assertIn("[Source](https://example.test/source)", proc.stdout)

    def test_ungrounded_response_retries_once(self):
        proc, requests = self.run_search(
            [response(False, "unsupported"), response(True, "grounded")], "find", "exact", "thing"
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(requests), 2)
        self.assertNotIn("unsupported", proc.stdout)
        retry_query = requests[1]["contents"][0]["parts"][0]["text"]
        self.assertIn("previous attempt returned no source-backed", retry_query)
        self.assertIn("retrying once", proc.stderr)

    def test_second_ungrounded_response_fails_cleanly(self):
        proc, requests = self.run_search([response(False), response(False)], "obscure", "thing")
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(len(requests), 2)
        self.assertEqual(proc.stdout, "")
        self.assertIn("no source-backed spans after one focused retry", proc.stderr)

    def test_time_range_is_forwarded_on_retry(self):
        proc, requests = self.run_search(
            [response(False), response(True)],
            "--start",
            "2026-01-01T00:00:00Z",
            "--end",
            "2026-02-01T00:00:00Z",
            "dated",
            "search",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(requests), 2)
        for request in requests:
            search = request["tools"][0]["googleSearch"]
            self.assertEqual(search["timeRangeFilter"]["startTime"], "2026-01-01T00:00:00Z")

    def test_missing_api_key_fails_without_request(self):
        env = {key: value for key, value in os.environ.items() if key != "OPENCODE_CLIPROXY_API_KEY"}
        with tempfile.TemporaryDirectory() as home:
            env["HOME"] = home
            proc = subprocess.run(
                [str(SCRIPT), "query"], capture_output=True, text=True, env=env, timeout=10
            )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("OPENCODE_CLIPROXY_API_KEY is not set", proc.stderr)


if __name__ == "__main__":
    unittest.main()
