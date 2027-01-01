"""Stand-in for `claude -p` in tests: replays a scripted scenario.

FAKE_CLAUDE_SCENARIO points at a JSON file: {"plan": [step, ...], "direct": [...], "arena": [...],
"apply": [...], "fix": [...], "review": [...]}. Each call of a kind consumes the next step:
{"reply": str, "cost": float, "error": bool, "write": {relpath: text}, "delete": [relpath]}.
Paths are relative to the working directory. Every call's argv is appended to <scenario>.calls.jsonl.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

KINDS = ("plan", "build", "arena", "apply", "fix", "review")


def kind_of(prompt: str) -> str:
    match = re.search(r"\[overnight:(\w+)\]", prompt)
    found = match.group(1) if match else "unknown"
    return "direct" if found == "build" else found


def main() -> int:
    prompt = sys.stdin.read()
    scenario_path = Path(os.environ["FAKE_CLAUDE_SCENARIO"])
    scenario = json.loads(scenario_path.read_text(encoding="utf-8"))
    counts_path = scenario_path.with_suffix(".counts.json")
    counts = json.loads(counts_path.read_text(encoding="utf-8")) if counts_path.exists() else {}
    kind = kind_of(prompt)
    index = counts.get(kind, 0)
    counts[kind] = index + 1
    counts_path.write_text(json.dumps(counts), encoding="utf-8")
    with scenario_path.with_suffix(".calls.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({"kind": kind, "argv": sys.argv[1:], "cwd": os.getcwd(), "prompt": prompt}) + "\n")
    steps = scenario.get(kind, [])
    step = steps[min(index, len(steps) - 1)] if steps else {"reply": "ok"}
    for rel, text in (step.get("write") or {}).items():
        target = Path.cwd() / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    for rel in step.get("delete") or []:
        (Path.cwd() / rel).unlink(missing_ok=True)
    error = bool(step.get("error"))
    payload = {"type": "result", "subtype": "error_during_execution" if error else "success",
               "is_error": error, "result": step.get("reply", "ok"), "total_cost_usd": float(step.get("cost", 0.01))}
    if step.get("limit"):
        # What the real CLI printed when the account hit its 5-hour limit mid-run.
        error = True
        payload.update({"subtype": "success", "is_error": True, "api_error_status": 429,
                        "api_error": "usage_limit_reached", "result": "You've hit your 5-hour limit"})
    print(json.dumps(payload))
    return 1 if error else 0


if __name__ == "__main__":
    sys.exit(main())
