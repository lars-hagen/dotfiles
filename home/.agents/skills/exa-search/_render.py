"""Compact rendering shared by Exa search helpers."""

from __future__ import annotations

import json
import re

from _client import ExaError, escape_metadata

BODY_CONTROLS = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")


def clean_evidence(value: str) -> str:
    value = BODY_CONTROLS.sub("", value)
    lines = (line.strip() for line in value.splitlines())
    return "\n".join(line for line in lines if line and line != "...")


def clip(value: str, limit: int) -> str:
    value = BODY_CONTROLS.sub("", value)
    if len(value) <= limit:
        return value
    floor = limit * 3 // 5
    cut = max(value.rfind("\n", floor, limit), value.rfind(". ", floor, limit))
    if cut < floor:
        cut = limit
    elif value[cut:cut + 2] == ". ":
        cut += 1
    return value[:cut].rstrip() + "…"


def normalize_results(
    value: str | dict, operation: str, evidence_limit: int = 2000
) -> list[dict]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError as error:
            raise ExaError(f"Exa {operation} returned malformed JSON: {error}") from error
    if not isinstance(value, dict) or not isinstance(value.get("results"), list):
        raise ExaError(f"Exa {operation} returned unexpected JSON")

    records: list[dict] = []
    seen_urls: set[str] = set()
    for result in value["results"]:
        if not isinstance(result, dict):
            continue
        url = result.get("url")
        url = escape_metadata(url.strip()) if isinstance(url, str) else ""
        if url and url in seen_urls:
            continue
        if url:
            seen_urls.add(url)
        title = result.get("title")
        title = (
            " ".join(escape_metadata(title).split())
            if isinstance(title, str) and title.strip()
            else "Untitled result"
        )
        published = result.get("publishedDate")
        published = (
            escape_metadata(published.strip()[:10])
            if isinstance(published, str) and published.strip()
            else ""
        )
        author = result.get("author")
        author = " ".join(escape_metadata(author).split()) if isinstance(author, str) else ""
        highlights = result.get("highlights")
        evidence = []
        if isinstance(highlights, list):
            for item in highlights:
                if isinstance(item, str):
                    cleaned = clean_evidence(item)
                    if cleaned:
                        evidence.append(cleaned)
        if not evidence:
            text = result.get("text")
            if isinstance(text, str) and text.strip():
                cleaned = clean_evidence(text)
                evidence = [cleaned] if cleaned else []
        evidence = list(dict.fromkeys(evidence))
        subpage_records: list[dict] = []
        seen_subpages: set[str] = set()
        subpages = result.get("subpages")
        if isinstance(subpages, list):
            for subpage in subpages:
                if not isinstance(subpage, dict):
                    continue
                sub_url = subpage.get("url")
                if not isinstance(sub_url, str) or not sub_url.strip():
                    continue
                sub_url = escape_metadata(sub_url.strip())
                if sub_url in seen_subpages:
                    continue
                seen_subpages.add(sub_url)
                sub_title = subpage.get("title")
                sub_title = (
                    " ".join(escape_metadata(sub_title).split())
                    if isinstance(sub_title, str) and sub_title.strip()
                    else "Untitled subpage"
                )
                subpage_records.append(
                    {"title": sub_title, "url": sub_url}
                )
        record = {"title": title, "url": url}
        if published:
            record["published_date"] = published
        if author:
            record["author"] = author
        if evidence:
            record["evidence"] = clip("\n".join(evidence), evidence_limit)
        if subpage_records:
            record["subpages"] = subpage_records
        records.append(record)
    return records


def render_records(records: list[dict]) -> str:
    blocks: list[str] = []
    for index, record in enumerate(records, 1):
        heading = f"## {index}. {record['title']}"
        if record.get("published_date"):
            heading += f" [{record['published_date']}]"
        lines = [heading]
        if record.get("url"):
            lines.append(record["url"])
        if record.get("author"):
            lines.append(f"Author: {record['author']}")
        if record.get("evidence"):
            lines.extend(["", record["evidence"]])
        if record.get("subpages"):
            links = [f"- {item['title']}: {item['url']}" for item in record["subpages"]]
            lines.extend(["", "Subpages:", *links])
        blocks.append("\n".join(lines))
    return "\n\n".join(blocks) if blocks else "No results."


def render_results(value: str | dict, operation: str) -> str:
    return render_records(normalize_results(value, operation))
