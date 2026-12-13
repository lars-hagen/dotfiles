"""Small standard-library client for the Parallel Search MCP endpoint."""

from __future__ import annotations

import json
import os
import re
import secrets
import urllib.error
import urllib.parse
import urllib.request

MCP_URL = "https://search.parallel.ai/mcp"
DEFAULT_TIMEOUT = 25.0
MAX_RESPONSE_BYTES = 10_000_000


class ParallelError(Exception):
    """A request, protocol, or response-shape failure."""


def session_id() -> str:
    configured = os.environ.get("PARALLEL_SESSION_ID", "").strip()
    return configured or secrets.token_hex(16)


def scrub(message: str) -> str:
    key = os.environ.get("PARALLEL_API_KEY", "")
    if not key:
        return message
    for value in (key, urllib.parse.quote(key, safe=""), urllib.parse.quote_plus(key, safe="")):
        if value:
            message = message.replace(value, "<redacted>")
    return message


def escape_metadata(value: str) -> str:
    return re.sub(r"[\r\n\x00-\x1f\x7f-\x9f]", "", value)


def clip(value: str, limit: int) -> str:
    value = re.sub(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]", "", value)
    lines = (line.strip() for line in value.splitlines())
    value = "\n".join(line for line in lines if line and line != "...")
    if len(value) <= limit:
        return value
    floor = limit * 3 // 5
    cut = max(value.rfind("\n", floor, limit), value.rfind(". ", floor, limit))
    if cut < floor:
        cut = limit
    elif value[cut:cut + 2] == ". ":
        cut += 1
    return value[:cut].rstrip() + "…"


def drop_repeated_title(value: str, title: str) -> str:
    lines = value.splitlines()
    if not lines:
        return value
    first = lines[0].lstrip("# ").strip()
    if first == title or title.startswith(first + " |") or first.startswith(title + " |"):
        return "\n".join(lines[1:]).lstrip()
    return value


def _extract_text(payload: object) -> str | None:
    if not isinstance(payload, dict):
        return None
    error = payload.get("error")
    if error is not None:
        detail = (error.get("message") or error.get("code")) if isinstance(error, dict) else error
        raise ParallelError(f"Parallel JSON-RPC error: {detail or 'unknown error'}")
    result = payload.get("result")
    if not isinstance(result, dict):
        return None
    content = result.get("content")
    texts = [
        entry.get("text")
        for entry in content if isinstance(entry, dict) and entry.get("type") == "text"
    ] if isinstance(content, list) else []
    texts = [text for text in texts if isinstance(text, str) and text.strip()]
    if result.get("isError") is True:
        raise ParallelError(f"Parallel tool call failed: {' '.join(texts) or 'unknown error'}")
    return "\n".join(texts) or None


def parse_response(body: str) -> str | None:
    frames = [body] if body.lstrip().startswith("{") else [
        line[5:] for line in body.splitlines() if line.startswith("data:")
    ]
    for frame in frames:
        frame = frame.strip()
        if not frame.startswith("{"):
            continue
        try:
            payload = json.loads(frame)
        except json.JSONDecodeError as error:
            raise ParallelError(f"Parallel returned malformed JSON: {error}") from error
        text = _extract_text(payload)
        if text:
            return text
    return None


def call_tool(
    name: str,
    arguments: dict,
    timeout: float = DEFAULT_TIMEOUT,
    search_config: dict | None = None,
) -> str:
    body = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode()
    headers = {
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
        "User-Agent": "opencode",
    }
    key = os.environ.get("PARALLEL_API_KEY", "")
    if search_config and not key:
        raise ParallelError("Parallel authenticated search options require PARALLEL_API_KEY")
    if key:
        headers["Authorization"] = f"Bearer {key}"
    if search_config:
        headers["x-parallel-search-config"] = json.dumps(
            search_config, ensure_ascii=False, separators=(",", ":")
        )
    request = urllib.request.Request(MCP_URL, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as error:
        raise ParallelError(f"Parallel {name} failed with HTTP {error.code}") from error
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as error:
        raise ParallelError(scrub(f"Parallel {name} request failed: {error}")) from error
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ParallelError(f"Parallel {name} response exceeded {MAX_RESPONSE_BYTES} bytes")
    try:
        text = parse_response(raw.decode())
    except UnicodeDecodeError as error:
        raise ParallelError(f"Parallel {name} returned non-UTF-8 content") from error
    if not text:
        raise ParallelError(f"Parallel {name} returned no usable content")
    return text


def payload(text: str, operation: str) -> dict:
    try:
        value = json.loads(text)
    except json.JSONDecodeError as error:
        raise ParallelError(f"Parallel {operation} returned malformed result JSON: {error}") from error
    if not isinstance(value, dict) or not isinstance(value.get("results"), list):
        raise ParallelError(f"Parallel {operation} returned an unexpected result")
    return value
