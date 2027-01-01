"""Runs headless `claude -p` calls and parses their JSON results."""
from __future__ import annotations

import json
import re
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .config import Config
from .proc import run, safe_env

READ_ONLY_TOOLS = ("Read", "Grep", "Glob")
EDIT_TOOLS = ("Read", "Edit", "Write", "Grep", "Glob")
ALWAYS_DENIED = (
    "Bash(git push:*)", "Bash(git commit:*)", "Bash(git reset:*)", "Bash(git checkout:*)",
    "Bash(git rebase:*)", "Bash(rm -rf:*)", "Bash(curl:*)", "Bash(wget:*)",
    "Bash(npm install:*)", "Bash(npm publish:*)", "WebFetch", "WebSearch",
    "Read(**/.env)", "Read(**/.env.*)", "Edit(**/.env*)", "Write(**/.env*)",
    # node_modules is a junction into the owner's real repo; .claude holds settings and hooks.
    "Edit(**/node_modules/**)", "Write(**/node_modules/**)", "Edit(**/.claude/**)", "Write(**/.claude/**)",
)


# The owner's user settings load (for skills like /arena), and with them their hooks. ECC's GateGuard
# denies the first Bash call of every session until someone "presents facts", which nobody can do
# unattended. The allow/deny lists above are the real limits, so it is off for agent calls only.
AGENT_ENV_DEFAULTS = {"ECC_GATEGUARD": "off"}


def agent_env(extra: dict[str, object] | None = None) -> dict[str, str]:
    """The environment for a headless claude call; the config's "env" entries still win."""
    return safe_env({**AGENT_ENV_DEFAULTS, **(extra or {})})


@dataclass(frozen=True)
class ClaudeResult:
    ok: bool
    text: str
    cost_usd: float
    error: str = ""


class NightOverError(RuntimeError):
    """Nothing more can be done tonight, and it is not the task's fault."""

    def __init__(self, message: str, cost_usd: float = 0.0) -> None:
        super().__init__(message)
        self.cost_usd = cost_usd


class UsageLimitError(NightOverError):
    """The account hit its usage or rate limit."""


class NightBudgetError(NightOverError):
    """The night's spend cap leaves no room for this call."""


MIN_CALL_USD = 0.05


def _is_usage_limit(payload: dict[str, Any]) -> bool:
    return payload.get("api_error_status") == 429 or "limit" in str(payload.get("api_error") or "")


def resolve_claude(setting: Any) -> list[str]:
    """Turns the "claude" config value into an argv prefix."""
    if isinstance(setting, list) and setting:
        return [str(part) for part in setting]
    if isinstance(setting, str) and setting not in ("", "auto"):
        return [setting]
    found = shutil.which("claude")
    if found and sys.platform == "win32" and Path(found).suffix.lower() in (".cmd", ".ps1", ""):
        # The npm shims mangle long arguments; call the real executable instead.
        exe = Path(found).parent / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
        if exe.is_file():
            return [str(exe)]
    if found:
        return [found]
    raise FileNotFoundError("could not find the claude CLI; set \"claude\" in overnight.json")


def build_args(cfg: Config, *, tools: tuple[str, ...], budget_usd: float,
               add_dirs: tuple[Path, ...] = ()) -> list[str]:
    # Only the owner's user settings: a worktree's .claude/ settings (which an agent could write) never load.
    args = [*resolve_claude(cfg["claude"]), "-p", "--output-format", "json",
            "--permission-mode", "acceptEdits", "--no-session-persistence", "--setting-sources", "user",
            "--max-budget-usd", f"{budget_usd:.2f}"]
    if cfg["model"]:
        args += ["--model", cfg["model"]]
    if cfg["strict_mcp"]:
        args += ["--strict-mcp-config"]
    for directory in add_dirs:
        args += ["--add-dir", str(directory)]
    args += ["--allowedTools", *tools]
    args += ["--disallowedTools", *ALWAYS_DENIED]
    return args


def parse_result(out: str) -> ClaudeResult:
    """Reads the final JSON object `claude -p --output-format json` prints."""
    payload = _last_json(out)
    if not isinstance(payload, dict) or ("result" not in payload and "is_error" not in payload):
        return ClaudeResult(False, out[-2000:], 0.0, "claude printed no JSON result")
    cost = float(payload.get("total_cost_usd") or 0.0)
    text = str(payload.get("result") or "")
    if _is_usage_limit(payload):
        raise UsageLimitError(f"usage limit reached: {text or payload.get('api_error')}", cost)
    if payload.get("is_error") or payload.get("subtype", "success") != "success":
        subtype = str(payload.get("subtype") or "")
        why = payload.get("api_error") or payload.get("terminal_reason") or (subtype if subtype != "success" else "")
        return ClaudeResult(False, text, cost, f"{why or 'error'}: {text[:200]}" if text else str(why or "error"))
    return ClaudeResult(True, text, cost)


def _over_budget(cfg: Config) -> NightBudgetError:
    return NightBudgetError(f"spent ${cfg.ledger.spent:.2f} of the ${cfg.limits['max_cost_usd']:.2f} budget")


def call(cfg: Config, prompt: str, cwd: Path, *, step: str, tools: tuple[str, ...], log: Path,
         add_dirs: tuple[Path, ...] = ()) -> ClaudeResult:
    """One model call, never allowed more than what is left of the night's spend cap."""
    step_budget = float(cfg["budgets_usd"].get(step, 2.0))
    budget = min(step_budget, float(cfg.limits["max_cost_usd"]) - cfg.ledger.spent)
    if budget < MIN_CALL_USD:
        raise _over_budget(cfg)
    try:
        result = _call(cfg, prompt, cwd, step=step, tools=tools, log=log, add_dirs=add_dirs, budget=budget)
    except NightOverError as exc:
        cfg.ledger.spent += exc.cost_usd
        raise
    cfg.ledger.spent += result.cost_usd
    if not result.ok and budget < step_budget and result.cost_usd >= budget:
        raise _over_budget(cfg)  # it failed because the night's money ran out, not because of the task
    return result


def _call(cfg: Config, prompt: str, cwd: Path, *, step: str, tools: tuple[str, ...], log: Path,
          add_dirs: tuple[Path, ...], budget: float) -> ClaudeResult:
    timeout = float(cfg["timeouts_s"].get(step, 1800))
    args = build_args(cfg, tools=tools, budget_usd=budget, add_dirs=add_dirs)
    proc = run(args, cwd, timeout=timeout, stdin=prompt, env=agent_env(cfg["env"]))
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(f"=== prompt ===\n{prompt}\n\n=== exit {proc.code} ===\n{proc.out}", encoding="utf-8")
    if proc.code == 124:
        # A killed call never reports its cost. Assume the most it could have spent, so the night's cap still holds.
        return ClaudeResult(False, "", budget, f"{step} timed out after {int(timeout)}s")
    result = parse_result(proc.out)
    if not proc.ok and result.ok:
        return ClaudeResult(False, result.text, result.cost_usd, f"claude exited {proc.code}")
    return result


def extract_json(text: str) -> dict[str, Any] | None:
    """The last JSON object in a model reply, fenced or bare."""
    fenced = re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.DOTALL)
    for block in reversed(fenced):
        try:
            value = json.loads(block)
            if isinstance(value, dict):
                return value
        except json.JSONDecodeError:
            continue
    value = _last_json(text)
    return value if isinstance(value, dict) else None


def _last_json(text: str) -> Any:
    decoder = json.JSONDecoder()
    found: Any = None
    index = text.find("{")
    while index != -1:
        try:
            value, end = decoder.raw_decode(text, index)
            found = value
            index = text.find("{", end)
        except json.JSONDecodeError:
            index = text.find("{", index + 1)
    return found
