"""Verbose-aware stderr logger with bounded JSONL file capture (stdlib only)."""

from __future__ import annotations

import json
import math
import os
import uuid
from datetime import datetime, timezone
from pathlib import Path

from terminal import Terminal


_LEVELS = ("debug", "info", "warning", "error")


def _utc_now():
    return datetime.now(timezone.utc).isoformat()


def _validate_context(context):
    """Flat scalar boundary: str/int/float/bool/None, finite floats only."""
    if context is None:
        return {}
    if not isinstance(context, dict):
        raise TypeError("context must be a dict of flat scalar values")
    clean = {}
    for key, value in context.items():
        if not isinstance(key, str):
            raise TypeError("context keys must be strings")
        if value is None or isinstance(value, (str, bool, int, float)):
            if isinstance(value, float) and not math.isfinite(value):
                raise TypeError("context[%r] must be finite, got %r" % (key, value))
            clean[key] = value
        else:
            raise TypeError(
                "context[%r] must be a flat scalar (str/int/float/bool/None), got %s"
                % (key, type(value).__name__)
            )
    return clean


def _detail_suffix(context):
    if not context:
        return ""
    return " (" + ", ".join("%s=%s" % (k, json.dumps(context[k], ensure_ascii=False)) for k in context) + ")"


def _open_private(path):
    """Open for append, creating with mode 0600; existing files untouched."""
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    return os.fdopen(fd, "a", encoding="utf-8")


class Logger:
    """Console signals on stderr; every level captured when log_file set."""

    def __init__(self, terminal=None, verbose=False, log_file=None, max_bytes=5 * 1024 * 1024, run_id=None):
        if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes <= 0:
            raise ValueError("max_bytes must be a positive int")
        self.terminal = terminal if terminal is not None else Terminal()
        self.verbose = bool(verbose)
        self.run_id = str(run_id) if run_id is not None else uuid.uuid4().hex
        self.max_bytes = max_bytes
        self.scope = ""
        self._state = {"closed": False}
        self._file = None
        if log_file is not None:
            path = Path(log_file)
            if path.exists() and not path.is_file():
                raise OSError("log_file is not a writable file: %s" % path)
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            self._file = {"path": path, "fp": _open_private(path)}

    def child(self, scope):
        """Share sink, run id, and closed state; nest scopes with a colon."""
        if not isinstance(scope, str) or not scope.strip():
            raise ValueError("child scope must be a non-empty string")
        scope = scope.strip()
        obj = Logger.__new__(Logger)
        obj.terminal = self.terminal
        obj.verbose = self.verbose
        obj.run_id = self.run_id
        obj.max_bytes = self.max_bytes
        obj.scope = scope if not self.scope else self.scope + ":" + scope
        obj._state = self._state
        obj._file = self._file
        return obj

    def _console_text(self, event, context, message):
        body = str(event) if message is None else str(message)
        if context and (self.verbose or message is None):
            body += _detail_suffix(context)
        if self.verbose and self.scope:
            body = "[" + self.scope + "] " + body
        return body

    def _log(self, level, event, context=None, message=None):
        if self._state["closed"]:
            raise ValueError("Logger is closed; cannot write event %r" % (event,))
        if level not in _LEVELS:
            raise ValueError("unknown level: %r" % (level,))
        if not isinstance(event, str) or not event:
            raise ValueError("event must be a non-empty string")
        clean = _validate_context(context)
        text = self._console_text(event, clean, message)
        # Console first so file failures stay visible.
        if level == "debug":
            if self.verbose:
                self.terminal.status("Debug: " + text, tone="muted")
        elif level == "info":
            self.terminal.status(text)
        elif level == "warning":
            self.terminal.warning(text)
        else:
            self.terminal.error(text)
        if self._file is not None:
            self._append_file(level, event, clean, message)

    def _append_file(self, level, event, context, message):
        state = self._file
        if state is None:
            return
        path = state["path"]
        record = {
            "timestamp": _utc_now(),
            "level": level,
            "event": event,
            "run_id": self.run_id,
            "scope": self.scope,
            "context": context,
        }
        if message is not None:
            record["message"] = str(message)
        line = json.dumps(record, ensure_ascii=False)
        size = (line + "\n").encode("utf-8")
        if len(size) > self.max_bytes:
            raise ValueError(
                "Log record exceeds the configured file size. "
                "Record only concise diagnostic fields."
            )
        if path.stat().st_size + len(size) > self.max_bytes:
            backup = path.with_name(path.name + ".1")
            if backup.exists():
                backup.unlink()
            fp = state["fp"]
            fp.flush()
            fp.close()
            os.replace(path, backup)
            state["fp"] = _open_private(path)
        state["fp"].write(line + "\n")
        state["fp"].flush()

    def info(self, event, context=None, message=None):
        self._log("info", event, context, message)

    def warning(self, event, context=None, message=None):
        self._log("warning", event, context, message)

    def error(self, event, context=None, message=None):
        self._log("error", event, context, message)

    def debug(self, event, context=None, message=None):
        self._log("debug", event, context, message)

    def close(self):
        """Idempotent; shared with children, so one close disables all."""
        if self._state["closed"]:
            return
        self._state["closed"] = True
        state = self._file
        if state is None:
            return
        fp = state["fp"]
        if not getattr(fp, "closed", False):
            fp.flush()
            fp.close()
