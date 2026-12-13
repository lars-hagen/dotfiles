#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["crawl4ai>=0.9.3,<0.10"]
# ///

"""Capture rendered web pages as LLM-ready text and browser artifacts."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import math
import re
import sys
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse


PRESET_EMITS = {
    "text": {"markdown"},
    "visual": {"screenshot"},
    "archive": {"markdown", "html", "mhtml", "links", "media"},
    "inspect": {"html", "network", "console", "links", "media"},
}
ALL_EMITS = {
    "markdown",
    "html",
    "cleaned-html",
    "screenshot",
    "pdf",
    "mhtml",
    "network",
    "console",
    "links",
    "media",
    "assets",
    "css",
    "js",
}
RELEVANT_REQUEST_TYPES = {"document", "script", "stylesheet", "xhr", "fetch"}
VISUAL_REQUEST_TYPES = {"image", "media", "font"}
VISUAL_EMITS = {"screenshot", "pdf", "mhtml", "media", "assets"}
MANAGED_ARTIFACT_FILES = {
    "page.md",
    "page.html",
    "page.cleaned.html",
    "screenshot.png",
    "page.pdf",
    "page.mhtml",
    "network.json",
    "console.json",
    "links.json",
    "media.json",
    "assets.json",
    "css.json",
    "js.json",
    "manifest.json",
}
EVAL_TIMEOUT_SECONDS = 5.0
# Max extra wait for network quiet once content is present and the DOM is
# stable. Perpetual connections (analytics beacons, polling, keepalive)
# would otherwise hold readiness until the full phase timeout.
NETWORK_SETTLE_GRACE_S = 3.0
DEFAULT_PROFILE_PATH = Path("~/.local/share/pagecap/profiles/default")
DEFAULT_EXTENSION_PATH = Path("~/.local/share/pagecap/extensions/ubolite")


class CaptureError(RuntimeError):
    pass


# Phases printed to stderr even without --verbose, so a hung capture shows
# where it is stuck. Every event is still recorded in manifest.json.
PROGRESS_EVENTS = frozenset(
    {
        "capture.init",
        "capture.started",
        "deps.loading",
        "deps.loaded",
        "browser.starting",
        "browser.started",
        "browser.page-created",
        "browser.closing",
        "browser.closed",
        "run.started",
        "run.heartbeat",
        "run.completed",
        "navigation.started",
        "navigation.completed",
        "readiness.started",
        "readiness.observed",
        "readiness.completed",
        "readiness.timeout",
        "scroll.started",
        "scroll.container",
        "scroll.completed",
        "scroll.stopped",
        "html.capture-started",
        "html.captured",
        "artifacts.written",
        "artifact.missing",
        "capture.completed",
    }
)


@dataclass
class Timeline:
    capture_id: str
    verbose: bool = False
    started: float = field(default_factory=time.monotonic)
    events: list[dict[str, Any]] = field(default_factory=list)

    def emit(self, event: str, **data: Any) -> None:
        elapsed_ms = round((time.monotonic() - self.started) * 1000)
        record = {
            "event": event,
            "capture_id": self.capture_id,
            "elapsed_ms": elapsed_ms,
            **data,
        }
        self.events.append(record)
        if self.verbose or event in PROGRESS_EVENTS:
            details = " ".join(f"{key}={value!r}" for key, value in data.items())
            print(f"[{elapsed_ms / 1000:7.2f}s] {event} {details}".rstrip(), file=sys.stderr, flush=True)


@dataclass
class RequestTracker:
    resource_types: set[str] = field(default_factory=lambda: set(RELEVANT_REQUEST_TYPES))
    pending: dict[int, tuple[str, str, float]] = field(default_factory=dict)

    def started(self, request: Any) -> None:
        if request.resource_type in self.resource_types:
            self.pending[id(request)] = (request.resource_type, request.url, time.monotonic())

    def finished(self, request: Any) -> None:
        self.pending.pop(id(request), None)

    @property
    def count(self) -> int:
        return len(self.pending)

    def pending_urls(self, limit: int = 10) -> list[str]:
        return [url for _, url, _ in list(self.pending.values())[:limit]]

    def pending_snapshot(self, now: float, limit: int = 10) -> list[dict[str, Any]]:
        return [
            {"url": url, "resource_type": resource_type, "age_ms": round((now - started) * 1000)}
            for resource_type, url, started in list(self.pending.values())[:limit]
        ]


def pending_url_list(tracker: RequestTracker, limit: int = 10) -> list[str]:
    return tracker.pending_urls(limit)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pagecap",
        description="Capture a rendered page as markdown, HTML, screenshots, and diagnostics.",
    )
    parser.add_argument("url", help="Page URL to capture.")
    parser.add_argument("--preset", choices=sorted(PRESET_EMITS), default="text", help="Capture preset (default: text).")
    parser.add_argument(
        "--emit",
        help="Comma-separated artifacts or 'all' (markdown, html, cleaned-html, screenshot, pdf, mhtml, network, console, links, media, assets, css, js). Overrides preset defaults.",
    )
    parser.add_argument("-o", "--output-dir", type=Path, help="Output directory (default: /tmp/pagecap/<slug>-<timestamp>).")
    parser.add_argument("--stdout", action="store_true", help="Print markdown to stdout after capture.")
    parser.add_argument("--overwrite", action="store_true", help="Reuse the output directory, removing prior Pagecap artifacts only.")
    parser.add_argument("--headed", action="store_true", help="Show the browser window (default: headless).")
    parser.add_argument("--ephemeral", action="store_true", help="Do not use a persistent browser profile.")
    parser.add_argument(
        "--profile",
        type=Path,
        default=DEFAULT_PROFILE_PATH,
        help="Persistent Chromium profile directory.",
    )
    parser.add_argument("--extension", action="append", type=Path, default=[], help="Extra unpacked extension directory (repeatable).")
    parser.add_argument(
        "--no-default-extension",
        action="store_true",
        help="Do not load Pagecap's bundled uBlock Origin Lite extension.",
    )
    parser.add_argument("--fresh", action="store_true", help="Bypass Crawl4AI's result cache. Live render is already the default.")
    parser.add_argument("--selector", help="Restrict extraction to a CSS selector.")
    parser.add_argument("--ready-selector", help="Require this selector in any frame before capture.")
    parser.add_argument("--assert-selector", action="append", default=[], help="Require a CSS selector in the final DOM (repeatable).")
    parser.add_argument("--assert-text", action="append", default=[], help="Require text in the final DOM (repeatable).")
    parser.add_argument("--assert-js", action="append", default=[], help="Require a JS expression to be truthy in some frame (repeatable).")
    parser.add_argument("--scroll", choices=("auto", "none"), default=None, help="Scroll containers before extraction (default: auto for markdown, none otherwise).")
    parser.add_argument("--max-scrolls", type=int, default=30, help="Maximum scroll steps per container (default: 30).")
    parser.add_argument("--scroll-delay", type=float, default=0.10, help="Seconds between scroll steps (default: 0.1).")
    parser.add_argument("--timeout", type=float, default=30.0, help="Seconds allowed per phase: navigation, readiness, scrolling (default: 30).")
    parser.add_argument("--quiet-ms", type=int, default=1000, help="Milliseconds of DOM quiet required before capture (default: 1000).")
    parser.add_argument("--min-chars", type=int, help="Minimum rendered characters (default: 1 for markdown, 0 otherwise).")
    parser.add_argument("--viewport-width", type=int, default=1440, help="Viewport width in px (default: 1440).")
    parser.add_argument("--viewport-height", type=int, help="Viewport height in px (default: 12000 text-only, 900 otherwise).")
    parser.add_argument("--verbose", action="store_true", help="Print all timeline events to stderr (progress events always print).")
    return parser


def resolve_emits(preset: str, raw: str | None) -> set[str]:
    if raw is None:
        return set(PRESET_EMITS[preset])
    names = {item.strip() for item in raw.split(",") if item.strip()}
    if not names:
        raise CaptureError("--emit must name at least one artifact")
    unknown = names - ALL_EMITS - {"all"}
    if unknown:
        raise CaptureError(f"Unknown artifact type: {', '.join(sorted(unknown))}")
    if "all" in names:
        return set(ALL_EMITS)
    return names


def resolve_cache_mode(fresh: bool) -> str:
    """Crawl4AI result-cache mode name.

    Pagecap always renders live so readiness, scrolling, and assertions run
    on every capture. ``--fresh`` is retained for compatibility.
    """
    return "bypass"


def derive_capture_settings(
    emits: set[str],
    scroll_arg: str | None,
    min_chars_arg: int | None,
    viewport_height_arg: int | None,
) -> tuple[bool, str, int, int]:
    needs_text = "markdown" in emits
    needs_visual = bool(emits & VISUAL_EMITS)
    text_mode = needs_text and not needs_visual
    scroll_mode = scroll_arg or ("auto" if needs_text else "none")
    min_chars = min_chars_arg if min_chars_arg is not None else (1 if needs_text else 0)
    if min_chars < 0:
        raise CaptureError("--min-chars must be >= 0")
    if viewport_height_arg is not None:
        if viewport_height_arg <= 0:
            raise CaptureError("--viewport-height must be > 0")
        viewport_height = viewport_height_arg
    else:
        viewport_height = 12000 if text_mode else 900
    return text_mode, scroll_mode, min_chars, viewport_height


def resolve_extension_paths(
    custom_paths: list[Path],
    *,
    include_default: bool,
    default_path: Path = DEFAULT_EXTENSION_PATH,
) -> list[Path]:
    paths: list[Path] = []
    expanded_default = default_path.expanduser().resolve()
    if include_default and expanded_default.is_dir():
        paths.append(expanded_default)
    for raw_path in custom_paths:
        path = raw_path.expanduser().resolve()
        if not path.is_dir():
            raise CaptureError(f"Extension directory not found: {path}")
        if path not in paths:
            paths.append(path)
    return paths


def slug_for_url(url: str) -> str:
    parsed = urlparse(url)
    host = parsed.hostname or "page"
    raw_path = unquote(parsed.path).strip("/").split("/")[-1] if parsed.path.strip("/") else "home"
    value = re.sub(r"[^a-zA-Z0-9._-]+", "-", f"{host}-{raw_path}").strip("-.")
    return value[:80] or "page"


def output_dir_for(args: argparse.Namespace) -> Path:
    if args.output_dir:
        return args.output_dir.expanduser().resolve()
    stamp = time.strftime("%Y%m%d-%H%M%S")
    return Path("/tmp/pagecap") / f"{slug_for_url(args.url)}-{stamp}"


def prepare_output_dir(path: Path, overwrite: bool) -> None:
    if path.exists() and not path.is_dir():
        raise CaptureError(f"Output path is not a directory: {path}")
    if path.exists() and any(path.iterdir()) and not overwrite:
        raise CaptureError(f"Output directory is not empty: {path}. Pass --overwrite to reuse it.")
    path.mkdir(parents=True, exist_ok=True)
    if overwrite:
        for name in MANAGED_ARTIFACT_FILES:
            target = path / name
            try:
                if target.is_file() or target.is_symlink():
                    target.unlink()
            except FileNotFoundError:
                continue


async def frame_metrics(
    page: Any,
    selector: str | None = None,
    timeout: float = EVAL_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    async def _one(frame: Any) -> dict[str, Any] | None:
        try:
            return await asyncio.wait_for(
                frame.evaluate(
                    """selector => {
                    const body = document.body;
                    return {
                        url: location.href,
                        text: body ? body.innerText.length : 0,
                        elements: document.getElementsByTagName('*').length,
                        links: document.links.length,
                        media: document.querySelectorAll('img,video,audio,source').length,
                        selectorFound: selector ? !!document.querySelector(selector) : false,
                    };
                }""",
                    selector,
                ),
                timeout=timeout,
            )
        except Exception:
            return None

    gathered = await asyncio.gather(*(_one(frame) for frame in page.frames))
    rows: list[dict[str, Any]] = [row for row in gathered if row]
    selector_found = any(bool(row["selectorFound"]) for row in rows)
    signature_payload = [[r["url"], r["text"], r["elements"], r["links"], r["media"]] for r in rows]
    signature = hashlib.sha256(json.dumps(signature_payload, sort_keys=True).encode()).hexdigest()[:16]
    return {
        "signature": signature,
        "text_chars": sum(r["text"] for r in rows),
        "elements": sum(r["elements"] for r in rows),
        "frames": len(rows),
        "selector_found": selector_found,
    }


async def wait_until_ready(
    page: Any,
    tracker: RequestTracker,
    timeline: Timeline,
    *,
    selector: str | None,
    min_chars: int,
    quiet_ms: int,
    timeout: float,
) -> dict[str, Any]:
    timeline.emit(
        "readiness.started",
        selector=selector,
        min_chars=min_chars,
        quiet_ms=quiet_ms,
        timeout_seconds=timeout,
    )
    started = time.monotonic()
    stable_since = started
    requests_idle_since: float | None = None
    first_content_at: float | None = None
    stable_content_since: float | None = None
    last_network_change = started
    last_pending_ids: set[int] = set()
    last_signature: str | None = None
    last_reported_second = -1
    latest: dict[str, Any] = {}
    if quiet_ms < 0:
        raise CaptureError("--quiet-ms must be >= 0")
    quiet_s = quiet_ms / 1000
    content_hold = 0.0 if quiet_ms <= 0 else min(0.5, quiet_s)
    network_need = 0.0 if quiet_ms <= 0 else min(0.25, quiet_s)
    poll_interval = min(0.25, max(0.05, quiet_s / 4)) if quiet_ms > 0 else 0.05

    while True:
        elapsed_before = time.monotonic() - started
        if elapsed_before >= timeout:
            latest = latest or {"signature": None, "text_chars": 0, "elements": 0, "frames": 0, "selector_found": False}
            latest["reason"] = "timeout"
            latest["elapsed_ms"] = round(elapsed_before * 1000)
            timeline.emit(
                "readiness.timeout",
                **latest,
                pending_requests=tracker.count,
                pending_urls=pending_url_list(tracker),
            )
            return latest
        remaining = max(0.1, timeout - elapsed_before)
        try:
            latest = await asyncio.wait_for(frame_metrics(page, selector), timeout=remaining)
        except asyncio.TimeoutError:
            latest = latest or {"signature": None, "text_chars": 0, "elements": 0, "frames": 0, "selector_found": False}
            latest["reason"] = "timeout"
            latest["elapsed_ms"] = round((time.monotonic() - started) * 1000)
            timeline.emit(
                "readiness.timeout",
                **latest,
                pending_requests=tracker.count,
                pending_urls=pending_url_list(tracker),
            )
            return latest
        now = time.monotonic()
        if latest["signature"] != last_signature:
            stable_since = now
            last_signature = latest["signature"]
        if tracker.count == 0:
            requests_idle_since = requests_idle_since or now
        else:
            requests_idle_since = None
        pending_ids = set(tracker.pending)
        if pending_ids != last_pending_ids:
            last_pending_ids = pending_ids
            last_network_change = now

        content_ready = latest["selector_found"] if selector else latest["text_chars"] >= min_chars
        if content_ready:
            first_content_at = first_content_at or now

        elapsed = now - started
        stable_for = now - stable_since
        requests_idle_for = now - requests_idle_since if requests_idle_since else 0.0
        content_stable = (
            content_ready
            and first_content_at is not None
            and now - first_content_at >= content_hold
            and stable_for * 1000 >= quiet_ms
        )
        if content_stable:
            stable_content_since = stable_content_since or now
        else:
            stable_content_since = None

        second = int(elapsed)
        if second != last_reported_second:
            timeline.emit(
                "readiness.observed",
                text_chars=latest["text_chars"],
                frames=latest["frames"],
                pending_requests=tracker.count,
                stable_ms=round(stable_for * 1000),
            )
            last_reported_second = second

        if content_stable and requests_idle_for >= network_need:
            latest["reason"] = "content-and-rendering-quiet"
            latest["elapsed_ms"] = round(elapsed * 1000)
            timeline.emit("readiness.completed", **latest)
            return latest

        if stable_content_since is not None and (
            now - max(stable_content_since, last_network_change) >= NETWORK_SETTLE_GRACE_S
        ):
            latest["reason"] = "content-stable-network-busy"
            latest["elapsed_ms"] = round(elapsed * 1000)
            latest["pending_requests"] = tracker.count
            latest["pending_urls"] = pending_url_list(tracker)
            latest["pending"] = tracker.pending_snapshot(now)
            timeline.emit("readiness.completed", **latest)
            return latest

        if elapsed >= timeout:
            latest["reason"] = "timeout"
            latest["elapsed_ms"] = round(elapsed * 1000)
            timeline.emit(
                "readiness.timeout",
                **latest,
                pending_requests=tracker.count,
                pending_urls=pending_url_list(tracker),
            )
            return latest
        await asyncio.sleep(poll_interval)


async def assert_page(page: Any, args: argparse.Namespace, timeline: Timeline) -> None:
    for selector in args.assert_selector:
        found = False
        for frame in page.frames:
            try:
                if await asyncio.wait_for(
                    frame.query_selector(selector), timeout=EVAL_TIMEOUT_SECONDS
                ):
                    found = True
                    break
            except Exception:
                continue
        if not found:
            raise CaptureError(f"Selector assertion failed: {selector}")
        timeline.emit("assertion.passed", kind="selector", expected=selector)

    if args.assert_text:
        texts = []
        for frame in page.frames:
            try:
                texts.append(
                    await asyncio.wait_for(
                        frame.locator("body").inner_text(), timeout=EVAL_TIMEOUT_SECONDS
                    )
                )
            except Exception:
                continue
        combined = "\n".join(texts)
        for expected in args.assert_text:
            if expected not in combined:
                raise CaptureError(f"Text assertion failed: {expected}")
            timeline.emit("assertion.passed", kind="text", expected=expected)

    for expression in args.assert_js:
        passed = False
        saw_value = False
        last_error: Exception | None = None
        for frame in page.frames:
            try:
                value = await asyncio.wait_for(
                    frame.evaluate(expression), timeout=EVAL_TIMEOUT_SECONDS
                )
                saw_value = True
                if bool(value):
                    passed = True
                    break
            except Exception as exc:
                last_error = exc
                continue
        if passed:
            timeline.emit("assertion.passed", kind="javascript", expected=expression)
            continue
        if not saw_value and last_error is not None:
            raise CaptureError(f"JavaScript assertion raised: {expression}: {last_error}") from last_error
        raise CaptureError(f"JavaScript assertion failed: {expression}")


async def auto_scroll(
    page: Any,
    timeline: Timeline,
    *,
    max_scrolls: int,
    delay: float,
    deadline: float | None = None,
) -> list[dict[str, Any]]:
    timeline.emit("scroll.started", max_scrolls=max_scrolls, delay_seconds=delay)
    captures: list[dict[str, Any]] = []
    step_delay = max(0.0, delay)
    for frame_index, frame in enumerate(page.frames):
        try:
            candidate = await asyncio.wait_for(
                frame.evaluate(
                    """() => {
                    const MARKERS = '[data-virtualize-id], [data-cangjie-leaf-block], .ReactVirtualized__Grid, [class*="virtual-list"], [data-index][style*="position: absolute"]';
                    const values = [document.scrollingElement, ...document.querySelectorAll('*')]
                        .filter(Boolean)
                        .filter((el, i, all) => all.indexOf(el) === i)
                        .filter(el => el.clientHeight > 100 && el.scrollHeight > el.clientHeight + 200);
                    let best = null, bestScore = -1;
                    for (const el of values) {
                        const text = (el.innerText || '').length;
                        const score = (el.scrollHeight - el.clientHeight) * Math.max(1, Math.min(text, 100000));
                        if (score > bestScore) { best = el; bestScore = score; }
                    }
                    window.__pagecapScroller = best;
                    window.__pagecapVirtualState = null;
                    const virtualized = !!(best && (best.matches(MARKERS) || best.querySelector(MARKERS)));
                    if (best && virtualized) {
                        const blocks = new Map();
                        const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
                        const hash = (s) => {
                            let h = 5381;
                            for (let i = 0; i < s.length; i++) h = (((h << 5) + h + s.charCodeAt(i)) >>> 0);
                            return h.toString(36);
                        };
                        const collect = () => {
                            let nodes = [...document.querySelectorAll('[data-block-uuid][data-cangjie-leaf-block]')];
                            if (!nodes.length && best.querySelectorAll) nodes = [...best.querySelectorAll('[data-index]')];
                            if (!nodes.length) nodes = [...best.children].filter(el => (el.innerText || '').trim());
                            for (const el of nodes) {
                                const text = norm(el.innerText);
                                if (!text) continue;
                                const stable = el.getAttribute('data-block-uuid') || el.getAttribute('data-index') || el.getAttribute('data-key') || el.id;
                                const key = stable ? ('id:' + stable) : ('hash:' + el.tagName + ':' + hash(text) + ':' + text.length);
                                if (!blocks.has(key)) blocks.set(key, el.outerHTML);
                            }
                            return blocks.size;
                        };
                        window.__pagecapVirtualState = {blocks, collect};
                        collect();
                    }
                    return best ? {
                        scrollHeight: best.scrollHeight,
                        clientHeight: best.clientHeight,
                        textChars: (best.innerText || '').length,
                        virtualized,
                        tag: best.tagName,
                        id: best.id || null,
                        className: typeof best.className === 'string' ? best.className.slice(0, 120) : null,
                    } : null;
                }""",
                ),
                timeout=EVAL_TIMEOUT_SECONDS,
            )
        except Exception:
            candidate = None
        if not candidate:
            continue
        if max_scrolls <= 0:
            captures.append({"frame": frame_index, "steps": 0, "capturedBlocks": 0, **candidate})
            continue
        if deadline is not None and time.monotonic() >= deadline:
            timeline.emit("scroll.stopped", frame=frame_index, reason="timeout")
            break

        distance = max(0, candidate["scrollHeight"] - candidate["clientHeight"])
        page_size = max(1, candidate["clientHeight"])
        natural_steps = max(1, math.ceil(distance / page_size))
        requested_steps = max(natural_steps, 15) if candidate["virtualized"] else natural_steps
        steps = min(max_scrolls, requested_steps)
        timeline.emit("scroll.container", frame=frame_index, steps=steps, **candidate)
        for step in range(1, steps + 1):
            if deadline is not None and time.monotonic() >= deadline:
                timeline.emit("scroll.stopped", frame=frame_index, reason="timeout")
                break
            try:
                await asyncio.wait_for(
                    frame.evaluate(
                        """fraction => {
                        const el = window.__pagecapScroller;
                        if (!el) return false;
                        if (window.__pagecapVirtualState) window.__pagecapVirtualState.collect();
                        const max = el.scrollHeight - el.clientHeight;
                        el.scrollTop = Math.round(Math.max(0, max) * fraction);
                        return true;
                    }""",
                        step / steps,
                    ),
                    timeout=EVAL_TIMEOUT_SECONDS,
                )
            except Exception:
                break
            if step_delay:
                await asyncio.sleep(step_delay)
        captured_blocks = 0
        if candidate["virtualized"]:
            try:
                captured_blocks = await asyncio.wait_for(
                    frame.evaluate(
                        """() => {
                        const state = window.__pagecapVirtualState;
                        const scroller = window.__pagecapScroller;
                        if (!state || !scroller) return 0;
                        state.collect();
                        const snapshot = document.createElement('article');
                        snapshot.setAttribute('data-pagecap-virtual-snapshot', '');
                        snapshot.innerHTML = [...state.blocks.values()].join('\\n');
                        const keep = new Set([...snapshot.querySelectorAll('*')]);
                        keep.add(snapshot);
                        if (scroller !== document.documentElement && scroller !== document.body && scroller !== document.scrollingElement) {
                            scroller.replaceWith(snapshot);
                        } else {
                            let removable = [...document.querySelectorAll('[data-block-uuid][data-cangjie-leaf-block]')]
                                .filter(el => !keep.has(el) && !el.closest('[data-pagecap-virtual-snapshot]'));
                            if (!removable.length && scroller.querySelectorAll) {
                                removable = [...scroller.querySelectorAll('[data-index]')]
                                    .filter(el => !keep.has(el) && !el.closest('[data-pagecap-virtual-snapshot]'));
                            }
                            for (const el of removable) el.remove();
                            document.body.appendChild(snapshot);
                        }
                        return state.blocks.size;
                    }"""
                    ),
                    timeout=EVAL_TIMEOUT_SECONDS,
                )
                timeline.emit("scroll.virtual-snapshot", frame=frame_index, blocks=captured_blocks)
            except Exception as exc:
                timeline.emit("scroll.virtual-snapshot-failed", frame=frame_index, error=str(exc))
        captures.append({"frame": frame_index, "steps": steps, "capturedBlocks": captured_blocks, **candidate})
    timeline.emit("scroll.completed", containers=len(captures), steps=sum(c["steps"] for c in captures))
    return captures


def markdown_text(value: Any) -> str:
    if value is None:
        return ""
    raw = getattr(value, "raw_markdown", None)
    return raw if isinstance(raw, str) else str(value)


def jsonable(value: Any) -> Any:
    if value is None:
        return None
    if hasattr(value, "model_dump"):
        return value.model_dump(mode="json")
    return value


def network_subset(events: list[Any], resource_types: set[str]) -> list[Any]:
    normalized = [jsonable(item) for item in events]
    normalized = [item for item in normalized if isinstance(item, dict)]
    urls = {
        item.get("url")
        for item in normalized
        if item.get("event_type") == "request" and item.get("resource_type") in resource_types
    }
    return [item for item in normalized if item.get("url") in urls]


def write_json(path: Path, value: Any) -> None:
    path.write_text(json.dumps(jsonable(value), indent=2, ensure_ascii=False, default=str) + "\n")


def write_artifacts(
    result: Any,
    emits: set[str],
    output_dir: Path,
    timeline: Timeline,
    manifest: dict[str, Any],
) -> dict[str, int]:
    written: dict[str, int] = {}

    def text(name: str, value: str) -> None:
        path = output_dir / name
        path.write_text(value, encoding="utf-8")
        written[name] = path.stat().st_size

    def binary(name: str, value: bytes) -> None:
        path = output_dir / name
        path.write_bytes(value)
        written[name] = path.stat().st_size

    def fail(name: str, message: str) -> None:
        missing.append(name)
        timeline.emit("artifact.missing", artifact=name, error=message)

    markdown = markdown_text(result.markdown)
    network = list(getattr(result, "network_requests", None) or [])
    missing: list[str] = []

    def note_missing(name: str) -> None:
        missing.append(name)
        timeline.emit("artifact.missing", artifact=name)

    if "markdown" in emits:
        text("page.md", markdown)
    if "html" in emits:
        text("page.html", result.html or "")
    if "cleaned-html" in emits:
        text("page.cleaned.html", result.cleaned_html or "")
    if "screenshot" in emits:
        if result.screenshot:
            try:
                binary("screenshot.png", base64.b64decode(result.screenshot))
            except Exception as exc:
                fail("screenshot", f"invalid screenshot data: {exc}")
        else:
            note_missing("screenshot")
    if "pdf" in emits:
        if isinstance(result.pdf, (bytes, bytearray)) and result.pdf:
            binary("page.pdf", bytes(result.pdf))
        else:
            note_missing("pdf")
    if "mhtml" in emits:
        if isinstance(result.mhtml, str) and result.mhtml:
            text("page.mhtml", result.mhtml)
        else:
            note_missing("mhtml")
    json_outputs = {
        "network": ("network.json", network),
        "console": ("console.json", getattr(result, "console_messages", None) or []),
        "links": ("links.json", result.links or {}),
        "media": ("media.json", result.media or {}),
        "assets": ("assets.json", network_subset(network, {"image", "media", "font"})),
        "css": ("css.json", network_subset(network, {"stylesheet"})),
        "js": ("js.json", network_subset(network, {"script"})),
    }
    for emit, (name, value) in json_outputs.items():
        if emit in emits:
            write_json(output_dir / name, value)
            written[name] = (output_dir / name).stat().st_size

    manifest["artifacts"] = written
    if missing:
        manifest["missing_artifacts"] = sorted(missing)
    timeline.emit(
        "artifacts.written",
        output_dir=str(output_dir),
        files=len(written) + 1,
        missing=sorted(missing),
    )
    manifest["timeline"] = timeline.events
    write_json(output_dir / "manifest.json", manifest)
    written["manifest.json"] = (output_dir / "manifest.json").stat().st_size
    if missing:
        raise CaptureError(
            f"Requested artifacts missing: {', '.join(sorted(missing))}. "
            f"Diagnostics in: {output_dir / 'manifest.json'}"
        )
    return written


async def capture(args: argparse.Namespace) -> tuple[Path, str]:
    timeline = Timeline(capture_id=uuid.uuid4().hex[:12], verbose=args.verbose)
    timeline.emit("capture.init", url=args.url, preset=args.preset)
    timeline.emit("deps.loading")
    from crawl4ai import AsyncWebCrawler, BrowserConfig, CacheMode, CrawlerRunConfig

    timeline.emit("deps.loaded")
    emits = resolve_emits(args.preset, args.emit)
    output_dir = output_dir_for(args)
    prepare_output_dir(output_dir, args.overwrite)
    capture_id = timeline.capture_id
    tracker = RequestTracker()
    readiness: dict[str, Any] = {}
    scrolls: list[dict[str, Any]] = []

    text_mode, scroll_mode, min_chars, viewport_height = derive_capture_settings(
        emits, args.scroll, args.min_chars, args.viewport_height
    )
    if emits & VISUAL_EMITS:
        tracker = RequestTracker(
            resource_types=set(RELEVANT_REQUEST_TYPES) | set(VISUAL_REQUEST_TYPES)
        )
    default_extension_dir = DEFAULT_EXTENSION_PATH.expanduser().resolve()
    if not args.no_default_extension and not default_extension_dir.is_dir():
        print(f"pagecap: default extension not found: {default_extension_dir}", file=sys.stderr)
    needs_network = bool(emits & {"network", "assets", "css", "js"})
    needs_console = "console" in emits
    phase_timeout = max(1.0, args.timeout)

    extra_args = []
    extension_paths = resolve_extension_paths(
        args.extension,
        include_default=not args.no_default_extension,
    )
    if extension_paths:
        extra_args.append("--load-extension=" + ",".join(map(str, extension_paths)))

    profile = args.profile.expanduser().resolve()
    browser_options: dict[str, Any] = {
        "headless": not args.headed,
        "verbose": False,
        "viewport_width": args.viewport_width,
        "viewport_height": viewport_height,
        "text_mode": text_mode,
        "avoid_ads": True,
        "extra_args": extra_args,
    }
    if not args.ephemeral:
        browser_options.update(use_persistent_context=True, user_data_dir=str(profile))

    run_options: dict[str, Any] = {
        "cache_mode": CacheMode[resolve_cache_mode(args.fresh).upper()],
        "wait_until": "domcontentloaded",
        "page_timeout": round(phase_timeout * 1000),
        "process_iframes": True,
        "css_selector": args.selector,
        "screenshot": "screenshot" in emits,
        "pdf": "pdf" in emits,
        "capture_mhtml": "mhtml" in emits,
        "capture_network_requests": needs_network,
        "capture_console_messages": needs_console,
        "verbose": False,
    }

    timeline.emit(
        "capture.started",
        url=args.url,
        preset=args.preset,
        emits=sorted(emits),
        fresh=args.fresh,
        cache_mode=str(run_options["cache_mode"]),
        headless=not args.headed,
        profile=None if args.ephemeral else str(profile),
        extensions=[str(path) for path in extension_paths],
        viewport_width=args.viewport_width,
        viewport_height=viewport_height,
        selector=args.selector,
        ready_selector=args.ready_selector,
        min_chars=min_chars,
        quiet_ms=args.quiet_ms,
        timeout_seconds=phase_timeout,
        scroll_delay_seconds=args.scroll_delay,
    )
    browser_config = BrowserConfig(**browser_options)
    run_config = CrawlerRunConfig(**run_options)

    crawler = AsyncWebCrawler(config=browser_config)
    started = False
    try:
        timeline.emit("browser.starting")
        await crawler.start()
        started = True
        timeline.emit("browser.started")
        strategy = crawler.crawler_strategy

        async def on_page_context_created(page: Any, context: Any, **_: Any) -> Any:
            page.on("request", tracker.started)
            page.on("requestfinished", tracker.finished)
            page.on("requestfailed", tracker.finished)
            timeline.emit("browser.page-created")
            return page

        async def before_goto(page: Any, context: Any, url: str, **_: Any) -> Any:
            timeline.emit("navigation.started", url=url)
            return page

        async def after_goto(page: Any, context: Any, url: str, **_: Any) -> Any:
            nonlocal readiness
            timeline.emit("navigation.completed", url=url)
            readiness = await wait_until_ready(
                page,
                tracker,
                timeline,
                selector=args.ready_selector,
                min_chars=min_chars,
                quiet_ms=args.quiet_ms,
                timeout=phase_timeout,
            )
            if readiness.get("reason") == "timeout":
                if args.ready_selector and not readiness.get("selector_found"):
                    raise CaptureError(
                        f"Readiness timeout waiting for selector: {args.ready_selector}"
                    )
                if min_chars > 0 and readiness.get("text_chars", 0) < min_chars:
                    raise CaptureError(
                        f"Readiness timeout: only {readiness.get('text_chars', 0)} chars, "
                        f"expected at least {min_chars}"
                    )
            return page

        async def before_retrieve_html(page: Any, context: Any, **_: Any) -> Any:
            nonlocal scrolls
            if scroll_mode == "auto":
                scrolls = await auto_scroll(
                    page,
                    timeline,
                    max_scrolls=args.max_scrolls,
                    delay=args.scroll_delay,
                    deadline=time.monotonic() + phase_timeout,
                )
                await asyncio.sleep(max(0.25, args.quiet_ms / 1000))
            await assert_page(page, args, timeline)
            timeline.emit("html.capture-started")
            return page

        async def before_return_html(page: Any, context: Any, html: str, **_: Any) -> Any:
            timeline.emit("html.captured", bytes=len((html or "").encode()))
            return html

        strategy.set_hook("on_page_context_created", on_page_context_created)
        strategy.set_hook("before_goto", before_goto)
        strategy.set_hook("after_goto", after_goto)
        strategy.set_hook("before_retrieve_html", before_retrieve_html)
        strategy.set_hook("before_return_html", before_return_html)

        async def run_with_heartbeat() -> Any:
            task = asyncio.ensure_future(crawler.arun(args.url, config=run_config))
            try:
                run_started = time.monotonic()
                while not task.done():
                    try:
                        await asyncio.wait_for(asyncio.shield(task), timeout=5.0)
                    except asyncio.TimeoutError:
                        timeline.emit(
                            "run.heartbeat",
                            phase="arun",
                            elapsed_ms=round((time.monotonic() - run_started) * 1000),
                        )
                return await task
            except asyncio.CancelledError:
                task.cancel()
                raise

        timeline.emit("run.started")
        result = await run_with_heartbeat()
        timeline.emit("run.completed", success=getattr(result, "success", None))
    finally:
        if started:
            timeline.emit("browser.closing")
            await crawler.close()
            timeline.emit("browser.closed")

    if not result.success:
        raise CaptureError(result.error_message or "Crawl4AI reported an unsuccessful capture")

    markdown = markdown_text(result.markdown)
    manifest = {
        "capture_id": capture_id,
        "requested_url": args.url,
        "final_url": result.url,
        "title": (result.metadata or {}).get("title"),
        "status_code": result.status_code,
        "preset": args.preset,
        "emits": sorted(emits),
        "fresh": args.fresh,
        "cache_mode": str(run_options["cache_mode"]),
        "cache_status": getattr(result, "cache_status", None),
        "headless": not args.headed,
        "profile": None if args.ephemeral else str(profile),
        "extensions": [str(path) for path in extension_paths],
        "viewport": {"width": args.viewport_width, "height": viewport_height},
        "selector": args.selector,
        "ready_selector": args.ready_selector,
        "min_chars": min_chars,
        "quiet_ms": args.quiet_ms,
        "timeout_seconds": phase_timeout,
        "scroll_delay_seconds": args.scroll_delay,
        "readiness": readiness,
        "scroll": {"mode": scroll_mode, "containers": scrolls},
        "counts": {
            "markdown_chars": len(markdown),
            "html_chars": len(result.html or ""),
            "cleaned_html_chars": len(result.cleaned_html or ""),
            "network_events": len(getattr(result, "network_requests", None) or []),
            "console_messages": len(getattr(result, "console_messages", None) or []),
        },
    }
    timeline.emit("capture.completed", status_code=result.status_code, markdown_chars=len(markdown))
    write_artifacts(result, emits, output_dir, timeline, manifest)
    return output_dir, markdown


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        output_dir, markdown = asyncio.run(capture(args))
    except KeyboardInterrupt:
        print("pagecap: interrupted", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"pagecap: {exc}", file=sys.stderr)
        return 1
    if args.stdout:
        sys.stdout.write(markdown)
        if markdown and not markdown.endswith("\n"):
            sys.stdout.write("\n")
    else:
        print(output_dir)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
