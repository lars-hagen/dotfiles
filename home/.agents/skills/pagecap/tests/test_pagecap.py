import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace


MODULE_PATH = Path(__file__).parents[1] / "pagecap.py"
SPEC = importlib.util.spec_from_file_location("pagecap", MODULE_PATH)
pagecap = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
sys.modules[SPEC.name] = pagecap
SPEC.loader.exec_module(pagecap)


class PagecapTests(unittest.TestCase):
    def test_preset_artifacts_are_copied(self):
        emits = pagecap.resolve_emits("text", None)
        self.assertEqual(emits, {"markdown"})
        emits.add("html")
        self.assertEqual(pagecap.PRESET_EMITS["text"], {"markdown"})

    def test_all_artifacts(self):
        self.assertEqual(pagecap.resolve_emits("text", "all"), pagecap.ALL_EMITS)

    def test_unknown_artifact_fails(self):
        with self.assertRaises(pagecap.CaptureError):
            pagecap.resolve_emits("text", "markdown,unknown")

    def test_all_with_unknown_fails(self):
        with self.assertRaises(pagecap.CaptureError):
            pagecap.resolve_emits("text", "all,unknown")

    def test_url_slug(self):
        self.assertEqual(
            pagecap.slug_for_url("https://docs.example.com/a/Useful%20Page"),
            "docs.example.com-Useful-Page",
        )
        self.assertEqual(
            pagecap.slug_for_url("https://example.com/"),
            "example.com-home",
        )

    def test_nonempty_output_requires_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / "existing").write_text("data")
            with self.assertRaises(pagecap.CaptureError):
                pagecap.prepare_output_dir(path, overwrite=False)
            pagecap.prepare_output_dir(path, overwrite=True)

    def test_overwrite_cleans_only_managed_files(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / "page.md").write_text("old markdown")
            (path / "screenshot.png").write_bytes(b"old")
            (path / "notes.txt").write_text("user file")
            pagecap.prepare_output_dir(path, overwrite=True)
            self.assertFalse((path / "page.md").exists())
            self.assertFalse((path / "screenshot.png").exists())
            self.assertEqual((path / "notes.txt").read_text(), "user file")

    def test_derive_capture_settings(self):
        text_mode, scroll_mode, min_chars, viewport = pagecap.derive_capture_settings(
            {"markdown"}, None, None, None
        )
        self.assertEqual((text_mode, scroll_mode, min_chars, viewport), (True, "auto", 1, 12000))
        text_mode, scroll_mode, min_chars, viewport = pagecap.derive_capture_settings(
            {"screenshot"}, None, None, None
        )
        self.assertEqual((text_mode, scroll_mode, min_chars, viewport), (False, "none", 0, 900))
        text_mode, scroll_mode, min_chars, viewport = pagecap.derive_capture_settings(
            {"markdown", "screenshot"}, None, None, None
        )
        self.assertEqual((text_mode, scroll_mode, min_chars, viewport), (False, "auto", 1, 900))
        _, scroll_mode, _, _ = pagecap.derive_capture_settings({"markdown"}, "none", None, None)
        self.assertEqual(scroll_mode, "none")

    def test_derive_capture_settings_rejects_bad_values(self):
        with self.assertRaises(pagecap.CaptureError):
            pagecap.derive_capture_settings({"markdown"}, None, -1, None)
        with self.assertRaises(pagecap.CaptureError):
            pagecap.derive_capture_settings({"markdown"}, None, None, 0)

    def test_resolve_cache_mode_always_live(self):
        self.assertEqual(pagecap.resolve_cache_mode(False), "bypass")
        self.assertEqual(pagecap.resolve_cache_mode(True), "bypass")

    def test_empty_emit_fails(self):
        with self.assertRaises(pagecap.CaptureError):
            pagecap.resolve_emits("text", " , ")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            default = root / "default"
            custom = root / "custom"
            default.mkdir()
            custom.mkdir()
            self.assertEqual(
                pagecap.resolve_extension_paths(
                    [custom, custom], include_default=True, default_path=default
                ),
                [default.resolve(), custom.resolve()],
            )
            self.assertEqual(
                pagecap.resolve_extension_paths([], include_default=False, default_path=default),
                [],
            )
            with self.assertRaises(pagecap.CaptureError):
                pagecap.resolve_extension_paths(
                    [root / "missing"], include_default=False, default_path=default
                )

    def test_default_profile_path(self):
        self.assertEqual(
            pagecap.build_parser().get_default("profile"),
            pagecap.DEFAULT_PROFILE_PATH,
        )

    def test_missing_binary_artifact_writes_manifest_then_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            output_dir = Path(directory)
            timeline = pagecap.Timeline(capture_id="test")
            result = SimpleNamespace(
                markdown="hi",
                html="<p>hi</p>",
                cleaned_html="",
                screenshot=None,
                pdf=None,
                mhtml=None,
                network_requests=[],
                console_messages=[],
                links={},
                media={},
            )
            with self.assertRaises(pagecap.CaptureError):
                pagecap.write_artifacts(result, {"screenshot"}, output_dir, timeline, {})
            manifest = json.loads((output_dir / "manifest.json").read_text())
            self.assertIn("screenshot", manifest.get("missing_artifacts", []))
            self.assertTrue(
                any(event.get("event") == "artifact.missing" for event in manifest["timeline"])
            )

    def test_network_subset_includes_matching_response(self):
        events = [
            {"event_type": "request", "url": "https://x/app.js", "resource_type": "script"},
            {"event_type": "response", "url": "https://x/app.js", "status": 200},
            {"event_type": "request", "url": "https://x/a.png", "resource_type": "image"},
        ]
        self.assertEqual(len(pagecap.network_subset(events, {"script"})), 2)


class PagecapAsyncTests(unittest.IsolatedAsyncioTestCase):
    async def test_wait_until_ready_quiet_zero_completes_fast(self):
        class Frame:
            async def evaluate(self, *_args, **_kwargs):
                return {
                    "url": "https://example.com/",
                    "text": 50,
                    "elements": 10,
                    "links": 1,
                    "media": 0,
                    "selectorFound": False,
                }

        class Page:
            frames = [Frame()]

        tracker = pagecap.RequestTracker()
        timeline = pagecap.Timeline(capture_id="test-quiet-zero")
        result = await pagecap.wait_until_ready(
            Page(), tracker, timeline, selector=None, min_chars=1, quiet_ms=0, timeout=5.0
        )
        self.assertEqual(result.get("reason"), "content-and-rendering-quiet")

    async def test_wait_until_ready_negative_quiet_fails(self):
        class Page:
            frames = []

        with self.assertRaises(pagecap.CaptureError):
            await pagecap.wait_until_ready(
                Page(),
                pagecap.RequestTracker(),
                pagecap.Timeline(capture_id="test-quiet-neg"),
                selector=None,
                min_chars=0,
                quiet_ms=-1,
                timeout=1.0,
            )

    async def test_wait_until_ready_timeout_reports_pending(self):
        class Frame:
            async def evaluate(self, *_args, **_kwargs):
                return {
                    "url": "https://example.com/",
                    "text": 0,
                    "elements": 1,
                    "links": 0,
                    "media": 0,
                    "selectorFound": False,
                }

        class Request:
            resource_type = "document"
            url = "https://example.com/pending.js"

        class Page:
            frames = [Frame()]

        tracker = pagecap.RequestTracker()
        tracker.started(Request())
        timeline = pagecap.Timeline(capture_id="test-timeout")
        result = await pagecap.wait_until_ready(
            Page(), tracker, timeline, selector=None, min_chars=1000, quiet_ms=1000, timeout=0.3
        )
        self.assertEqual(result.get("reason"), "timeout")
        timeout_events = [e for e in timeline.events if e.get("event") == "readiness.timeout"]
        self.assertTrue(timeout_events)
        self.assertIn("https://example.com/pending.js", timeout_events[0].get("pending_urls", []))

    async def test_auto_scroll_zero_max_scrolls_short_circuits(self):
        class Frame:
            async def evaluate(self, *_args, **_kwargs):
                return {
                    "scrollHeight": 5000,
                    "clientHeight": 900,
                    "textChars": 1000,
                    "virtualized": False,
                    "tag": "DIV",
                    "id": "content",
                    "className": "",
                }

        class Page:
            frames = [Frame()]

        timeline = pagecap.Timeline(capture_id="test-scroll-zero")
        captures = await pagecap.auto_scroll(Page(), timeline, max_scrolls=0, delay=0.0)
        self.assertEqual(len(captures), 1)
        self.assertEqual(captures[0]["steps"], 0)

    async def test_wait_until_ready_stable_with_idle_network(self):
        class Frame:
            async def evaluate(self, *_args, **_kwargs):
                return {
                    "url": "https://example.com/",
                    "text": 50,
                    "elements": 10,
                    "links": 1,
                    "media": 0,
                    "selectorFound": False,
                }

        class Page:
            frames = [Frame()]

        result = await pagecap.wait_until_ready(
            Page(),
            pagecap.RequestTracker(),
            pagecap.Timeline(capture_id="test-idle"),
            selector=None,
            min_chars=1,
            quiet_ms=200,
            timeout=10.0,
        )
        self.assertEqual(result.get("reason"), "content-and-rendering-quiet")

    async def test_wait_until_ready_perpetual_requests_give_up_with_busy_reason(self):
        class Frame:
            async def evaluate(self, *_args, **_kwargs):
                return {
                    "url": "https://example.com/",
                    "text": 50,
                    "elements": 10,
                    "links": 1,
                    "media": 0,
                    "selectorFound": False,
                }

        class Request:
            resource_type = "fetch"
            url = "https://telemetry.example.com/beacon"

        class Page:
            frames = [Frame()]

        tracker = pagecap.RequestTracker()
        tracker.started(Request())
        timeline = pagecap.Timeline(capture_id="test-busy")
        old_grace = pagecap.NETWORK_SETTLE_GRACE_S
        pagecap.NETWORK_SETTLE_GRACE_S = 0.3
        try:
            result = await pagecap.wait_until_ready(
                Page(),
                tracker,
                timeline,
                selector=None,
                min_chars=1,
                quiet_ms=200,
                timeout=30.0,
            )
        finally:
            pagecap.NETWORK_SETTLE_GRACE_S = old_grace
        self.assertEqual(result.get("reason"), "content-stable-network-busy")
        self.assertLess(result.get("elapsed_ms", 30000), 10000)
        completed = [e for e in timeline.events if e.get("event") == "readiness.completed"]
        self.assertTrue(completed)
        self.assertIn(
            "https://telemetry.example.com/beacon", completed[-1].get("pending_urls", [])
        )

    async def test_assert_selector_failure_raises(self):
        class Frame:
            async def query_selector(self, _selector):
                return None

        class Page:
            frames = [Frame()]

        args = pagecap.build_parser().parse_args(["https://example.com/"])
        args.assert_selector = [".missing"]
        with self.assertRaises(pagecap.CaptureError):
            await pagecap.assert_page(Page(), args, pagecap.Timeline(capture_id="test-assert"))


if __name__ == "__main__":
    unittest.main()
