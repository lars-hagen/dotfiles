"""Shared Exa command-line argument helpers."""

from __future__ import annotations

import argparse
import datetime as dt

CATEGORIES = (
    "company",
    "publication",
    "news",
    "pdf",
    "github",
    "personal-site",
    "people",
    "financial-report",
)


def iso_date(value: str) -> str:
    try:
        parsed = dt.date.fromisoformat(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("must be an ISO date in YYYY-MM-DD form") from error
    if parsed.isoformat() != value:
        raise argparse.ArgumentTypeError("must be an ISO date in YYYY-MM-DD form")
    return value
