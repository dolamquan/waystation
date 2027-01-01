"""Files the loop leaves in its state folder: lock, status.json, scoreboard.jsonl, REPORT.md."""
from __future__ import annotations

import json
import contextlib
import os
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Iterator

from .proc import pid_alive

LOCK, STATUS, SCOREBOARD, REPORT, STOP = "lock", "status.json", "scoreboard.jsonl", "REPORT.md", "STOP"


HEARTBEAT_S = 60.0


class LockedError(RuntimeError):
    """Another loop is already running on this state folder."""


def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _write_json(path: Path, data: dict[str, Any]) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def acquire_lock(state_dir: Path, max_age_s: float | None = None) -> None:
    """Takes the lock. A lock older than max_age_s is stale even if its pid is alive (pids get reused)."""
    path = state_dir / LOCK
    if path.exists():
        try:
            held = json.loads(path.read_text(encoding="utf-8"))
            age = time.time() - path.stat().st_mtime
        except (OSError, json.JSONDecodeError):
            held, age = {}, 0.0
        pid = int(held.get("pid") or 0)
        fresh = max_age_s is None or age < max_age_s
        if pid != os.getpid() and pid_alive(pid) and fresh:
            raise LockedError(f"a loop is already running (pid {pid}, since {held.get('started')})")
        path.unlink(missing_ok=True)
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError as exc:
        raise LockedError("another loop took the lock at the same moment") from exc
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump({"pid": os.getpid(), "started": now_iso()}, fh)


@contextlib.contextmanager
def heartbeat(state_dir: Path, every_s: float = HEARTBEAT_S) -> Iterator[None]:
    """Keeps the lock's age near zero, so a long round is never mistaken for a dead one."""
    done = threading.Event()

    def beat() -> None:
        while not done.wait(every_s):
            with contextlib.suppress(OSError):
                os.utime(state_dir / LOCK)

    thread = threading.Thread(target=beat, daemon=True)
    thread.start()
    try:
        yield
    finally:
        done.set()
        thread.join()


def release_lock(state_dir: Path) -> None:
    (state_dir / LOCK).unlink(missing_ok=True)


def write_status(state_dir: Path, **fields: Any) -> dict[str, Any]:
    path = state_dir / STATUS
    current = read_json(path)
    merged = {**current, **fields, "pid": os.getpid(), "updated_at": now_iso()}
    _write_json(path, merged)
    return merged


def read_json(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def append_record(state_dir: Path, record: dict[str, Any]) -> None:
    with (state_dir / SCOREBOARD).open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(record) + "\n")


def read_records(state_dir: Path) -> list[dict[str, Any]]:
    path = state_dir / SCOREBOARD
    if not path.is_file():
        return []
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def stop_requested(state_dir: Path) -> bool:
    return (state_dir / STOP).exists()


def _cell(value: Any) -> str:
    return str(value).replace("|", "\\|").replace("\n", " ")[:160]


def render_report(state_dir: Path, status: dict[str, Any], repo: Path) -> str:
    night = status.get("night", "")
    rows = [r for r in read_records(state_dir) if r.get("night") == night and not r.get("done")]
    landed = [r for r in rows if r.get("landed")]
    cost = sum(float(r.get("cost_usd") or 0) for r in rows)
    branch = status.get("branch", "")
    lines = [
        f"# Overnight report: {night}",
        "",
        f"- **State:** {status.get('state', '?')}" + (f" ({status['stop_reason']})" if status.get("stop_reason") else ""),
        f"- **Branch:** `{branch}` in `{repo}`",
        f"- **Rounds:** {len(rows)}, **landed:** {len(landed)}, **rejected:** {len(rows) - len(landed)}",
        f"- **Spend:** ${cost:.2f}",
        "",
        "| # | Task | Mode | Result | Why | Cost |",
        "|---|---|---|---|---|---|",
    ]
    for r in rows:
        result = f"landed `{str(r.get('sha', ''))[:8]}`" if r.get("landed") else f"rejected at {r.get('stage')}"
        lines.append(f"| {r.get('round')} | {_cell(r.get('title') or '(no task)')} | {r.get('mode') or '-'} | "
                     f"{result} | {_cell(r.get('reason') or '')} | ${float(r.get('cost_usd') or 0):.2f} |")
    lines += [
        "",
        "## Review it",
        "",
        "From your own checkout:",
        "",
        "```",
        f'git fetch "{repo}" {branch}:{branch}',
        f"git log --oneline main..{branch}",
        f"git diff main...{branch}",
        "```",
        "",
        "Per-round logs, task files and diffs are in `rounds/` next to this report.",
    ]
    return "\n".join(lines) + "\n"


def write_report(state_dir: Path, status: dict[str, Any], repo: Path) -> None:
    (state_dir / REPORT).write_text(render_report(state_dir, status, repo), encoding="utf-8")
