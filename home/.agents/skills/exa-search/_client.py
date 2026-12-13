"""Shared JSON-RPC client for the Exa MCP endpoint.

Standard library only. Used by the helpers in this
directory. The optional EXA_API_KEY is sent as the `exaApiKey` URL query
parameter (matching opencode's built-in websearch backend) and is never
printed, persisted, or included in error output.
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

EXA_MCP_BASE = "https://mcp.exa.ai/mcp"
EXA_API_BASE = "https://api.exa.ai"
EXA_TOOLS = "web_search_exa,web_fetch_exa,web_search_advanced_exa"
DEFAULT_TIMEOUT = 25.0
MAX_RESPONSE_BYTES = 10_000_000


class ExaError(Exception):
    """Any failure talking to Exa or parsing its response."""


def endpoint() -> str:
    """MCP URL with advanced search enabled and optional authentication."""
    params = {"tools": EXA_TOOLS}
    key = os.environ.get("EXA_API_KEY", "")
    if key:
        params["exaApiKey"] = key
    return f"{EXA_MCP_BASE}?{urllib.parse.urlencode(params)}"


def scrub(message: str) -> str:
    """Remove the API key from a message in case it ever leaks in."""
    key = os.environ.get("EXA_API_KEY", "")
    if not key:
        return message
    variants = {
        key,
        urllib.parse.quote(key, safe=""),
        urllib.parse.quote_plus(key, safe=""),
    }
    for variant in variants:
        if variant and variant in message:
            message = message.replace(variant, "<redacted>")
    return message


def escape_metadata(value: str) -> str:
    return re.sub(r"[\r\n\x00-\x1f\x7f-\x9f]", "", value)


def _content_texts(result: dict) -> list[str] | None:
    content = result.get("content")
    if not isinstance(content, list):
        return None
    return [
        entry.get("text")
        for entry in content
        if isinstance(entry, dict)
        and entry.get("type") == "text"
        and isinstance(entry.get("text"), str)
    ]


def _extract_text(payload: object) -> str | None:
    """Return joined text entries, or None when the payload has none.

    Raises ExaError on JSON-RPC errors and tool-level (isError) failures.
    """
    if not isinstance(payload, dict):
        return None
    if payload.get("error") is not None:
        error = payload["error"]
        if isinstance(error, dict):
            detail = error.get("message") or error.get("code")
        else:
            detail = error
        if detail:
            raise ExaError(f"Exa JSON-RPC error: {detail}")
        raise ExaError("Exa JSON-RPC error")
    result = payload.get("result")
    if not isinstance(result, dict):
        return None
    texts = _content_texts(result)
    if result.get("isError") is True:
        reason = " ".join(text.strip() for text in texts or [] if text.strip())
        if reason:
            raise ExaError(f"Exa tool call failed: {reason}")
        raise ExaError("Exa tool call failed")
    if texts is None:
        return None
    joined = "\n".join(text for text in texts if text.strip())
    return joined or None


def _parse_frame(raw: str) -> str | None:
    raw = raw.strip()
    if not raw.startswith("{"):
        return None
    try:
        payload = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise ExaError(f"Exa returned malformed JSON: {error}") from error
    return _extract_text(payload)


def parse_response(body: str) -> str | None:
    """Accept direct JSON (like opencode) or SSE `data:` frames (current wire format)."""
    if body.strip().startswith("{"):
        direct = _parse_frame(body)
        if direct:
            return direct
    for line in body.splitlines():
        if line.startswith("data:"):
            text = _parse_frame(line[len("data:"):])
            if text:
                return text
    return None


def call_tool(name: str, arguments: dict, timeout: float = DEFAULT_TIMEOUT) -> str:
    """POST one JSON-RPC tools/call and return the joined text entries."""
    body = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        },
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    request = urllib.request.Request(
        endpoint(),
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            # Cloudflare rejects the default Python UA on this host
            # (Error 1010 browser_signature_banned), so identify as opencode,
            # whose backend call this replays.
            "User-Agent": "opencode",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as error:
        raise ExaError(f"Exa {name} failed with HTTP {error.code}") from error
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as error:
        raise ExaError(scrub(f"Exa {name} request failed: {error}")) from error
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ExaError(f"Exa {name} response exceeded {MAX_RESPONSE_BYTES} bytes")
    try:
        text_body = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ExaError(f"Exa {name} returned a non-UTF-8 response: {error}") from error
    if not text_body.strip():
        raise ExaError(f"Exa {name} returned an empty response")
    text = parse_response(text_body)
    if not text:
        raise ExaError(f"Exa {name} returned an unexpected response (no usable text content)")
    return text


def call_api(path: str, arguments: dict, timeout: float = DEFAULT_TIMEOUT) -> dict:
    """Call an authenticated Exa REST endpoint and return its JSON object."""
    key = os.environ.get("EXA_API_KEY", "")
    if not key:
        raise ExaError(f"Exa {path} requires EXA_API_KEY")
    body = json.dumps(arguments, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        f"{EXA_API_BASE}{path}",
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "opencode",
            "x-api-key": key,
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as error:
        raise ExaError(f"Exa {path} failed with HTTP {error.code}") from error
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as error:
        raise ExaError(scrub(f"Exa {path} request failed: {error}")) from error
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ExaError(f"Exa {path} response exceeded {MAX_RESPONSE_BYTES} bytes")
    try:
        value = json.loads(raw.decode("utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise ExaError(f"Exa {path} returned malformed JSON: {error}") from error
    if not isinstance(value, dict):
        raise ExaError(f"Exa {path} returned unexpected JSON")
    if value.get("error"):
        raise ExaError(f"Exa {path} failed: {scrub(str(value['error']))}")
    return value
