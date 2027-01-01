"""BACKLOG.md: a human-editable list with Todo, Done and Needs human sections.

The script, not a model, moves items between sections, so a task lands at most once
and a task that keeps failing goes to a human instead of being retried every night.
"""
from __future__ import annotations

import difflib
import re
from pathlib import Path

TODO, DONE, NEEDS_HUMAN = "Todo", "Done", "Needs human"
EXAMPLE = "(example)"  # marks the template's placeholder lines, which are never real work
_MATCH_CUTOFF = 0.8
# Only notes this loop wrote; an owner's own " — only for GET" is part of the task.
_NOTE = re.compile(r" — (?:failed \d+x|\S+ r\d+ `).*$")
_ITEM = re.compile(r"^\s*[-*]\s+(?:\[[ xX]\]\s+)?(?P<text>.+?)\s*$")


def _sections(lines: list[str]) -> dict[str, tuple[int, int]]:
    """Section name -> (first body line, end line exclusive)."""
    heads = [(i, line[3:].strip()) for i, line in enumerate(lines) if line.startswith("## ")]
    spans: dict[str, tuple[int, int]] = {}
    for n, (index, name) in enumerate(heads):
        end = heads[n + 1][0] if n + 1 < len(heads) else len(lines)
        spans[name.lower()] = (index + 1, end)
    return spans


def _normalise(text: str) -> str:
    return re.sub(r"\s+", " ", text.strip().strip("`*_")).lower()


def _ensure(lines: list[str], name: str) -> list[str]:
    if name.lower() in _sections(lines):
        return lines
    body = [*lines]
    while body and not body[-1].strip():
        body.pop()
    return [*body, "", f"## {name}", ""]


def read_lines(path: Path) -> list[str]:
    text = path.read_text(encoding="utf-8") if path.is_file() else "# Backlog\n"
    lines = text.splitlines()
    for name in (TODO, DONE, NEEDS_HUMAN):
        lines = _ensure(lines, name)
    return lines


def items(path: Path, section: str = TODO) -> list[str]:
    lines = read_lines(path)
    start, end = _sections(lines)[section.lower()]
    found = []
    for line in lines[start:end]:
        match = _ITEM.match(line)
        if match and not line.lstrip().startswith("<!--"):
            text = _NOTE.sub("", match.group("text")).strip()
            if not text.lower().startswith(EXAMPLE):
                found.append(text)
    return found


def is_example(line: str) -> bool:
    """True for a template placeholder: a list item that starts with the marker."""
    match = _ITEM.match(line)
    return (match.group("text") if match else line.strip()).lower().startswith(EXAMPLE)


def find(path: Path, item: str, section: str = TODO) -> str:
    """The section's own wording of `item`, allowing small rewording by a model. '' when it is not there."""
    known = {_normalise(text): text for text in items(path, section)}
    match = difflib.get_close_matches(_normalise(item), list(known), n=1, cutoff=_MATCH_CUTOFF) if item.strip() else []
    return known[match[0]] if match else ""


def _remove(lines: list[str], item: str) -> list[str]:
    start, end = _sections(lines)[TODO.lower()]
    wanted = _normalise(item)
    for index in range(start, end):
        match = _ITEM.match(lines[index])
        if match and _normalise(_NOTE.sub("", match.group("text"))) == wanted:
            return [*lines[:index], *lines[index + 1:]]
    return lines


def _append(lines: list[str], section: str, line: str) -> list[str]:
    start, end = _sections(lines)[section.lower()]
    insert = end
    while insert > start and not lines[insert - 1].strip():
        insert -= 1
    return [*lines[:insert], line, *lines[insert:]]


def _write(path: Path, lines: list[str]) -> None:
    path.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")


def move(path: Path, item: str, section: str, note: str) -> None:
    """Moves an item out of Todo (if it is there) into `section`, with a note."""
    lines = _remove(read_lines(path), item)
    mark = "x" if section == DONE else " "
    # Model-written text: one line only, so it can never add a "## " section of its own.
    flat_item, flat_note = " ".join(item.split()), " ".join(str(note).split())
    _write(path, _append(lines, section, f"- [{mark}] {flat_item} — {flat_note}"))


def add_todos(path: Path, new_items: list[str]) -> list[str]:
    """Appends follow-ups not already anywhere in the backlog. Returns what was added."""
    lines = read_lines(path)
    known = {_normalise(i) for s in (TODO, DONE, NEEDS_HUMAN) for i in items(path, s)}
    added = []
    for raw in new_items:
        text = " ".join(str(raw).split())
        if text and _normalise(text) not in known:
            lines = _append(lines, TODO, f"- [ ] {text}")
            known.add(_normalise(text))
            added.append(text)
    _write(path, lines)
    return added
