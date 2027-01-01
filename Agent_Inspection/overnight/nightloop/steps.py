"""The model-driven steps of a round: plan, build (direct or arena), fix and review."""
from __future__ import annotations

import json
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import backlog
from .claude import EDIT_TOOLS, READ_ONLY_TOOLS, call, extract_json
from .config import Config
from .proc import run
from .workspace import GateResult, Worktree

MODES = ("direct", "arena")
# Bash only for the arena's own bookkeeping script, never Python in general (that would bypass every deny rule).
ARENA_TOOLS = ("Agent", "Task", "Skill", "Read", "Write", "Edit", "Grep", "Glob",
               "Bash(python3 *bracket.py*)", "Bash(python *bracket.py*)")
PROTECTED_RULE = "Existing test files and test configuration are read-only: put new tests in new files."


@dataclass(frozen=True)
class Task:
    title: str
    mode: str
    body: str
    acceptance: tuple[str, ...]
    backlog_item: str


@dataclass(frozen=True)
class Outcome:
    ok: bool
    detail: str
    cost_usd: float = 0.0
    data: dict[str, Any] = field(default_factory=dict)


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8") if path.is_file() else "(none)"


def _bullets(values: list[str] | tuple[str, ...]) -> str:
    return "\n".join(f"- {v}" for v in values) or "- (none)"


def _gate_list(cfg: Config) -> str:
    lines = "\n".join(f"- `{g['cmd']}`" for g in cfg["gates"])
    if any("{changed}" in g["cmd"] for g in cfg["gates"]):
        lines += "\n  (`{changed}` stands for the files you changed, relative to the project folder.)"
    covers = sorted({p for g in cfg["gates"] for p in g.get("covers") or ["*"]})
    if "*" not in covers:
        lines += (f"\n  A change is rejected if no command checks it. Checked files: {', '.join(covers)}; "
                  f"allowed without a check: {', '.join(cfg['unchecked_ok'])}.")
    return lines


def _tool_prefix(cmd: str) -> str:
    return cmd.split("{changed}")[0].strip()


def plan_prompt(cfg: Config, history: list[dict[str, Any]]) -> str:
    recent = [f"{h.get('title')}: {'landed' if h.get('landed') else 'rejected, ' + str(h.get('reason'))}"
              for h in history[-8:]]
    arena_note = ('"arena" when the task has real design choices and several plausible approaches; '
                  if cfg["arena"]["agents"] >= 2 else "only \"direct\" (the arena is turned off); ")
    return f"""[overnight:plan]
You are the planner for an unattended overnight loop that improves the project at {cfg.repo / cfg['workdir']}.
Nobody is awake to answer questions. Read code as much as you need, but change nothing.

# Goals (written by the owner; every task must serve them)
{_read(cfg.goals_path)}

# Backlog: Todo (prefer these, most valuable first)
{_bullets(backlog.items(cfg.backlog_path, backlog.TODO))}

# Needs a human (never pick these)
{_bullets(backlog.items(cfg.backlog_path, backlog.NEEDS_HUMAN))}

# Recent rounds
{_bullets(recent)}

Pick ONE task that a single focused change can finish and that the gates can verify:
{_gate_list(cfg)}
If the Todo list is empty, you may propose one task that clearly serves the goals.
Mode: {arena_note}"direct" for small, well-defined changes.
Write the task so a stranger with no access to this conversation could do it: the exact files,
the conventions to follow, what must not change. {PROTECTED_RULE}

Reply with ONLY one JSON object:
{{"status": "task", "backlog_item": "<the exact Todo text, or empty>", "title": "<80 chars max>",
 "mode": "direct|arena", "task": "<the full standalone task>", "acceptance": ["<checkable criterion>", "..."]}}
or, when nothing worth doing remains: {{"status": "done", "reason": "<why>"}}
"""


def parse_plan(cfg: Config, reply: str) -> Task | str:
    """A Task, or the string "done", or raises ValueError with what was wrong."""
    data = extract_json(reply)
    if data is None:
        raise ValueError("the planner returned no JSON")
    if data.get("status") == "done":
        return "done"
    title, body = str(data.get("title") or "").strip(), str(data.get("task") or "").strip()
    acceptance = tuple(str(a).strip() for a in data.get("acceptance") or [] if str(a).strip())
    if not title or not body:
        raise ValueError("the planner's task has no title or description")
    if not acceptance:
        raise ValueError("the planner's task has no acceptance criteria")
    forced = {"always": "arena", "never": "direct"}.get(str(cfg["arena"].get("mode") or "auto"))
    mode = forced or str(data.get("mode") or "direct")
    if mode not in MODES or (mode == "arena" and cfg["arena"]["agents"] < 2):
        mode = "direct"
    # The script moves backlog items by their exact text, so use the backlog's wording, never the model's.
    named = str(data.get("backlog_item") or "").strip()
    item = backlog.find(cfg.backlog_path, named)
    if not item and backlog.find(cfg.backlog_path, named or title, backlog.NEEDS_HUMAN):
        raise ValueError("the planner picked a task that needs a human")
    return Task(title[:80], mode, body, acceptance, item)


def plan(cfg: Config, rdir: Path, history: list[dict[str, Any]]) -> Outcome:
    result = call(cfg, plan_prompt(cfg, history), cfg.repo, step="plan", tools=READ_ONLY_TOOLS, log=rdir / "plan.log")
    if not result.ok:
        return Outcome(False, f"planner failed: {result.error}", result.cost_usd)
    try:
        parsed = parse_plan(cfg, result.text)
    except ValueError as exc:
        return Outcome(False, str(exc), result.cost_usd)
    if parsed == "done":
        return Outcome(True, "done", result.cost_usd, {"done": True})
    return Outcome(True, "planned", result.cost_usd, {"task": parsed})


def write_task_file(cfg: Config, task: Task, wt: Worktree, rdir: Path) -> Path:
    path = rdir / "task.md"
    rdir.mkdir(parents=True, exist_ok=True)
    path.write_text(f"""# {task.title}

{task.body}

## Acceptance criteria
{_bullets(task.acceptance)}

## Where to work
- The project is at `{wt.path / cfg['workdir']}` (a git worktree of the repository at `{wt.path}`).
- Edit files only inside `{wt.path}`.

## Rules
- {PROTECTED_RULE}
- These commands must pass, run from the project folder:
{_gate_list(cfg)}
- Do not commit, push, reset or install packages. Do not touch `.env` files or secrets.
- Keep the change focused on this task.

## The owner's goals
{_read(cfg.goals_path)}
""", encoding="utf-8")
    return path


def build_tools(cfg: Config) -> tuple[str, ...]:
    gate_tools = tuple(f"Bash({_tool_prefix(g['cmd'])}:*)" for g in cfg["gates"])
    return (*EDIT_TOOLS, *gate_tools, "Bash(git status:*)", "Bash(git diff:*)", *cfg["extra_build_tools"])


def build_direct(cfg: Config, task_md: Path, wt: Worktree, rdir: Path) -> Outcome:
    prompt = f"""[overnight:build]
Implement the task in {task_md}. Read it first; it is your whole brief.
Work only inside {wt.path}. Before you finish, run every gate command listed in the task from
{wt.path / cfg['workdir']} and fix what fails. Nobody can answer questions: make reasonable choices.
End with a three-line summary of what you changed."""
    result = call(cfg, prompt, wt.path, step="direct", tools=build_tools(cfg), log=rdir / "build.log", add_dirs=(rdir,))
    return Outcome(result.ok, result.text[-1500:] if result.ok else f"builder failed: {result.error}", result.cost_usd)


def _arena_winner(cfg: Config, wt: Worktree) -> dict[str, Any] | None:
    bracket = Path(cfg["arena"]["skill_dir"]).expanduser() / "bracket.py"
    proc = run([sys.executable, str(bracket), "winner", "--json"], wt.path, timeout=120)
    if not proc.ok:
        return None
    try:
        report = json.loads(proc.out[proc.out.find("{"):])
    except json.JSONDecodeError:
        return None
    return report if isinstance(report, dict) and report.get("solution") else None


def build_arena(cfg: Config, task_md: Path, wt: Worktree, rdir: Path) -> Outcome:
    agents = int(cfg["arena"]["agents"])
    prompt = f"""/arena --agents {agents} The complete task is in the file {task_md}. Use that file's contents, word for word, as the arena task.
This run is unattended: the operator already approved the size, so do not ask anything; start now.
The only shell command you may run is the skill's bracket.py (as `python3 "<skill dir>/bracket.py" ...`, with no `cd` or `&&`).
Create and copy files with the Write and Read tools, never with shell commands.
Do not apply the winning solution to any files. Finish the tournament and stop. [overnight:arena]"""
    spent = 0.0
    result = call(cfg, prompt, wt.path, step="arena", tools=ARENA_TOOLS, log=rdir / "arena.log", add_dirs=(rdir,))
    spent += result.cost_usd
    if not result.ok:
        return Outcome(False, f"arena failed: {result.error}", spent)
    winner = _arena_winner(cfg, wt)
    if winner is None:
        return Outcome(False, "the arena finished without a winner", spent)
    solution = Path(str(winner["solution"]))
    solution = solution if solution.is_absolute() else wt.path / solution
    apply_prompt = f"""[overnight:apply]
An arena tournament picked a winning solution for the task in {task_md}.
The winning solution is in {solution}. Read it, then apply its code changes to the project files in {wt.path}.
The operator pre-approved applying it. Apply it faithfully; fix only what is needed for the gates in the task to pass.
Do not modify anything under {wt.path / '.arena'}. End with a three-line summary."""
    applied = call(cfg, apply_prompt, wt.path, step="apply", tools=build_tools(cfg), log=rdir / "apply.log", add_dirs=(rdir,))
    spent += applied.cost_usd
    card = str(winner.get("card_line") or "")
    if not applied.ok:
        return Outcome(False, f"applying the arena winner failed: {applied.error}", spent)
    return Outcome(True, applied.text[-1500:], spent, {"champion": winner.get("champion"), "card": card})


def fix(cfg: Config, task_md: Path, wt: Worktree, gate: GateResult, rdir: Path, attempt: int) -> Outcome:
    prompt = f"""[overnight:fix]
The change in {wt.path} for the task in {task_md} failed its checks: {gate.reason}.

{gate.output[-5000:]}

Fix the cause in the code. {PROTECTED_RULE} If the failure is that protected files changed,
restore them exactly with the Edit tool and solve the task another way. End with a one-line summary."""
    result = call(cfg, prompt, wt.path, step="fix", tools=build_tools(cfg), log=rdir / f"fix-{attempt}.log", add_dirs=(rdir,))
    return Outcome(result.ok, result.text[-800:] if result.ok else f"fix failed: {result.error}", result.cost_usd)


def review(cfg: Config, task_md: Path, wt: Worktree, diff_path: Path, rdir: Path) -> Outcome:
    prompt = f"""[overnight:review]
You are a strict, independent reviewer for an unattended loop. You did not write this change.
Task and acceptance criteria: {task_md}
Owner's goals: {cfg.goals_path}
The full diff: {diff_path}
The code is checked out at {wt.path}. The gates already passed:
{_gate_list(cfg)}

Reject when any of these is true:
- an acceptance criterion is not met
- it weakens checks: skipped or deleted tests, loosened assertions, disabled lint or type rules
- it goes beyond the task, or does not serve the goals
- it adds secrets, network access the task did not ask for, or dead code
Otherwise accept. Do not reject over style alone.

Reply with ONLY one JSON object:
{{"verdict": "accept|reject", "reasons": ["..."], "followups": ["<up to 3 concrete next tasks worth doing>"]}}"""
    result = call(cfg, prompt, wt.path, step="review", tools=READ_ONLY_TOOLS, log=rdir / "review.log",
                  add_dirs=(rdir, cfg.state_dir))
    if not result.ok:
        return Outcome(False, f"reviewer failed: {result.error}", result.cost_usd)
    data = extract_json(result.text) or {}
    verdict = str(data.get("verdict") or "").lower()
    reasons = [str(r) for r in data.get("reasons") or []]
    followups = [str(f) for f in data.get("followups") or []][:3]
    if verdict not in ("accept", "reject"):
        return Outcome(False, "the reviewer gave no verdict", result.cost_usd, {"followups": followups})
    detail = "; ".join(reasons) or verdict
    return Outcome(verdict == "accept", detail, result.cost_usd, {"followups": followups, "reasons": reasons})
