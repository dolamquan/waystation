"""Loads and validates overnight.json, filling defaults for every optional key."""
from __future__ import annotations

import copy
import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

CONFIG_NAME = "overnight.json"

# What the gates `init` detects can really see (workdir-relative patterns). A gate without "covers" covers everything.
TYPESCRIPT = ["*.ts", "*.tsx"]
KNOWN_COVERS = {
    "npm run typecheck": TYPESCRIPT,
    "npx vitest related --run --passWithNoTests {changed}": TYPESCRIPT,
}

DEFAULTS: dict[str, Any] = {
    "workdir": ".",
    "base_ref": "main",
    "fetch": False,
    "branch_prefix": "overnight/",
    "claude": "auto",
    "model": "",
    "strict_mcp": True,
    "env": {},
    "gates": [],
    "gate_timeout_s": 1800,
    # Files that may land although no gate checks them: text and styling, never code.
    "unchecked_ok": ["*.md", "*.txt", "*.css", "*.svg"],
    "link_dirs": [],
    # Existing files matching these may not be modified or deleted (new tests are fine).
    "protected": [
        "*.test.ts", "*.test.tsx", "*.spec.ts", "*/tests/*", "tests/*", "*test_*.py", "*_test.py",
    ],
    # Files matching these may not be touched at all, not even created: agent settings and hooks,
    # instructions, CI, and anything that defines what the gates run.
    "forbidden": [
        ".claude/*", "*/.claude/*", ".mcp.json", "*/.mcp.json", "CLAUDE.md", "*/CLAUDE.md",
        ".github/*", "*/.github/*", ".husky/*", "*/.husky/*", ".gitignore", "*/.gitignore",
        "package.json", "*/package.json", "*vitest.config.*", "*jest.config.*", "*tsconfig*.json",
        "*conftest.py", "*pytest.ini", "*.overnight/*", "*node_modules*",
    ],
    "arena": {"agents": 8, "mode": "auto", "skill_dir": "~/.claude/skills/arena"},
    "limits": {
        "max_rounds": 6, "max_hours": 6.0, "max_cost_usd": 30.0,
        "max_rejections_in_row": 3, "fix_attempts": 1,
    },
    "budgets_usd": {"plan": 1.0, "direct": 5.0, "arena": 15.0, "apply": 3.0, "fix": 3.0, "review": 1.5},
    "timeouts_s": {"plan": 900, "direct": 3600, "arena": 10800, "apply": 1800, "fix": 1800, "review": 900},
    "extra_build_tools": [],
}


class ConfigError(ValueError):
    """Raised when overnight.json is missing or invalid."""


@dataclass
class Ledger:
    """What the night has spent, updated by every model call so no failure path can lose it."""
    spent: float = 0.0


@dataclass(frozen=True)
class Config:
    state_dir: Path
    repo: Path
    raw: dict[str, Any]
    ledger: Ledger = field(default_factory=Ledger)

    def __getitem__(self, key: str) -> Any:
        return self.raw[key]

    @property
    def limits(self) -> dict[str, Any]:
        return self.raw["limits"]

    @property
    def goals_path(self) -> Path:
        return self.state_dir / "GOALS.md"

    @property
    def backlog_path(self) -> Path:
        return self.state_dir / "BACKLOG.md"


def _merge(defaults: dict[str, Any], given: dict[str, Any]) -> dict[str, Any]:
    merged = copy.deepcopy(defaults)
    for key, value in given.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = {**merged[key], **value}
        else:
            merged[key] = value
    return merged


def _validate(raw: dict[str, Any]) -> None:
    if not isinstance(raw.get("repo"), str) or not raw["repo"]:
        raise ConfigError("overnight.json needs \"repo\": the path of the loop's own git clone")
    gates = raw["gates"]
    if not isinstance(gates, list) or not all(isinstance(g, dict) and g.get("cmd") for g in gates):
        raise ConfigError("\"gates\" must be a list of {\"name\", \"cmd\"} objects")
    if not gates:
        raise ConfigError("at least one gate is required: the loop never lands code that nothing checked")
    for key in ("max_rounds", "max_hours", "max_cost_usd", "max_rejections_in_row"):
        value = raw["limits"].get(key)
        if not isinstance(value, (int, float)) or value <= 0:
            raise ConfigError(f"limits.{key} must be a positive number")
    if raw["limits"].get("fix_attempts", 0) < 0:
        raise ConfigError("limits.fix_attempts cannot be negative")


def load_config(state_dir: str | os.PathLike[str]) -> Config:
    state = Path(state_dir).resolve()
    path = state / CONFIG_NAME
    if not path.is_file():
        raise ConfigError(f"no {CONFIG_NAME} in {state}")
    try:
        given = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ConfigError(f"{path} is not valid JSON: {exc}") from exc
    if not isinstance(given, dict):
        raise ConfigError(f"{path} must contain a JSON object")
    raw = _merge(DEFAULTS, given)
    _validate(raw)
    raw["gates"] = [{"covers": KNOWN_COVERS[g["cmd"]], **g} if g["cmd"] in KNOWN_COVERS else g for g in raw["gates"]]
    repo = Path(raw["repo"]).expanduser().resolve()
    if not (repo / ".git").exists():
        raise ConfigError(f"repo {repo} is not a git clone")
    return Config(state_dir=state, repo=repo, raw=raw)
