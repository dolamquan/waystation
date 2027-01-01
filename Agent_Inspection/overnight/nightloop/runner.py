"""The night: baseline check, then rounds until a stop rule fires."""
from __future__ import annotations

import time
from datetime import date
from pathlib import Path
from typing import Any, Callable

from . import backlog, state, steps
from .claude import NightOverError
from .config import Config
from .proc import keep_awake
from .workspace import (Worktree, create_worktree, diff_text, land, prepare_night_branch, remove_worktree,
                        run_gate, run_gates)

MAX_ATTEMPTS_PER_ITEM = 2
LOCK_SLACK_S = 2 * 3600  # a round may overrun max_hours; past this the lock is stale


def _stop_reason(cfg: Config, started: float, clock: Callable[[], float], rounds: int,
                 cost: float, rejections: int) -> str:
    limits = cfg.limits
    if state.stop_requested(cfg.state_dir):
        return "stop requested"
    if rounds >= limits["max_rounds"]:
        return f"reached {limits['max_rounds']} rounds"
    if clock() - started >= limits["max_hours"] * 3600:
        return f"reached the {limits['max_hours']} hour limit"
    if cost >= limits["max_cost_usd"]:
        return f"spent ${cost:.2f} of the ${limits['max_cost_usd']:.2f} budget"
    if rejections >= limits["max_rejections_in_row"]:
        return f"{rejections} rounds in a row were rejected"
    return ""


def missing_goals(cfg: Config) -> str:
    """An error when GOALS.md is absent or still the template, so a night never works on made-up goals."""
    text = cfg.goals_path.read_text(encoding="utf-8") if cfg.goals_path.is_file() else ""
    if text.strip() and not any(backlog.is_example(line) for line in text.splitlines()):
        return ""
    return f"write your own goals in {cfg.goals_path} first (replace the lines marked {backlog.EXAMPLE})"


def check_baseline(cfg: Config, branch: str) -> str:
    """Runs the gates on the untouched night branch. Returns an error or ''."""
    wt = create_worktree(cfg, branch, "baseline")
    try:
        ok, reason, output = run_gates(cfg, wt.path / cfg["workdir"], None)
        if not ok:
            log = cfg.state_dir / "baseline.log"
            log.write_text(output, encoding="utf-8")
            return f"the gates already fail before any change ({reason}); see {log}"
        return ""
    finally:
        remove_worktree(cfg, wt)


def _record(night: str, n: int, **fields: Any) -> dict[str, Any]:
    return {"night": night, "round": n, "id": f"{night}-r{n}", "title": "", "mode": "", "backlog_item": "",
            "landed": False, "stage": "", "reason": "", "files": [], "cost_usd": 0.0, "sha": "",
            "followups": [], **fields}


def _build_and_check(cfg: Config, task: steps.Task, wt: Worktree, rdir: Path) -> tuple[str, str, float, dict[str, Any]]:
    """Returns (failed stage or '', reason, cost, extra)."""
    task_md = steps.write_task_file(cfg, task, wt, rdir)
    builder = steps.build_arena if task.mode == "arena" else steps.build_direct
    built = builder(cfg, task_md, wt, rdir)
    cost, extra = built.cost_usd, dict(built.data)
    if not built.ok:
        return "build", built.detail, cost, extra
    gate = run_gate(cfg, wt)
    for attempt in range(1, int(cfg.limits["fix_attempts"]) + 1):
        if gate.ok or not gate.fixable:
            break
        fixed = steps.fix(cfg, task_md, wt, gate, rdir, attempt)
        cost += fixed.cost_usd
        gate = run_gate(cfg, wt)
    (rdir / "gate.log").write_text(f"{gate.reason}\n\n{gate.output}", encoding="utf-8")
    extra["files"] = list(gate.files)
    if not gate.ok:
        return "gate", gate.reason, cost, extra
    diff_path = rdir / "diff.patch"
    diff_path.write_text(diff_text(wt), encoding="utf-8")
    verdict = steps.review(cfg, task_md, wt, diff_path, rdir)
    cost += verdict.cost_usd
    extra["followups"] = verdict.data.get("followups", [])
    if not verdict.ok:
        return "review", verdict.detail, cost, extra
    return "", verdict.detail, cost, extra


def run_round(cfg: Config, night: str, branch: str, n: int, history: list[dict[str, Any]]) -> dict[str, Any]:
    rdir = cfg.state_dir / "rounds" / f"{night}-r{n}"
    rdir.mkdir(parents=True, exist_ok=True)
    planned = steps.plan(cfg, rdir, history)
    if not planned.ok:
        return _record(night, n, stage="plan", reason=planned.detail, cost_usd=planned.cost_usd)
    if planned.data.get("done"):
        return _record(night, n, done=True, stage="plan", reason="nothing left worth doing", cost_usd=planned.cost_usd)
    task: steps.Task = planned.data["task"]
    base = dict(title=task.title, mode=task.mode, backlog_item=task.backlog_item)
    wt = create_worktree(cfg, branch, f"r{n}")
    try:
        stage, reason, cost, extra = _build_and_check(cfg, task, wt, rdir)
        cost += planned.cost_usd
        if stage:
            return _record(night, n, **base, stage=stage, reason=reason, cost_usd=cost, **extra)
        sha = land(cfg, wt, branch, f"overnight: {task.title}\n\n{task.body[:1500]}")
        return _record(night, n, **base, landed=True, stage="land", reason=reason, cost_usd=cost, sha=sha, **extra)
    finally:
        remove_worktree(cfg, wt)


def update_backlog(cfg: Config, record: dict[str, Any], history: list[dict[str, Any]]) -> None:
    item = record.get("backlog_item") or ""
    tag = f"{record['night']} r{record['round']}"
    if record.get("landed"):
        backlog.move(cfg.backlog_path, item or record["title"], backlog.DONE, f"{tag} `{record['sha'][:8]}`")
        backlog.add_todos(cfg.backlog_path, record.get("followups") or [])
        return
    if not item or record.get("done"):
        return
    attempts = 1 + sum(1 for h in history if h.get("backlog_item") == item and not h.get("landed"))
    if attempts >= MAX_ATTEMPTS_PER_ITEM:
        backlog.move(cfg.backlog_path, item, backlog.NEEDS_HUMAN, f"failed {attempts}x, last: {record['reason'][:200]}")


def run_night(cfg: Config, *, clock: Callable[[], float] = time.time, night: str | None = None,
              keep_stop: bool = False) -> str:
    """Runs one night. Returns why it stopped. keep_stop honours a STOP asked for while the loop was starting."""
    sd = cfg.state_dir
    state.acquire_lock(sd, max_age_s=cfg.limits["max_hours"] * 3600 + LOCK_SLACK_S)
    if not keep_stop:
        (sd / state.STOP).unlink(missing_ok=True)
    night = night or date.today().isoformat()
    branch = f"{cfg['branch_prefix']}{night}"
    started = clock()
    status = state.write_status(sd, state="running", night=night, branch=branch, round=0, cost_usd=0.0,
                                stop_reason="", started_at=state.now_iso())
    keep_awake(True)
    reason = ""
    try:
        with state.heartbeat(sd):
            reason = _run_rounds(cfg, night, branch, started, clock)
        return reason
    except Exception as exc:  # noqa: BLE001 - always leave an honest status and report behind
        reason = f"error: {type(exc).__name__}: {exc}"
        return reason
    finally:
        keep_awake(False)
        status = state.write_status(sd, state="finished", stop_reason=reason, phase="", finished_at=state.now_iso())
        state.write_report(sd, status, cfg.repo)
        state.release_lock(sd)


def _run_rounds(cfg: Config, night: str, branch: str, started: float, clock: Callable[[], float]) -> str:
    """Prepares the branch, checks the baseline, then runs rounds. Returns why it stopped."""
    sd = cfg.state_dir
    problem = missing_goals(cfg) or prepare_night_branch(cfg, branch) or check_baseline(cfg, branch)
    if problem:
        return f"error: {problem}"
    rounds = rejections = 0
    # The spend cap is for the night, so earlier runs tonight count towards it.
    cfg.ledger.spent = sum(float(h.get("cost_usd") or 0) for h in state.read_records(sd) if h.get("night") == night)
    state.write_status(sd, cost_usd=round(cfg.ledger.spent, 4))
    while True:
        before = cfg.ledger.spent
        reason = _stop_reason(cfg, started, clock, rounds, before, rejections)
        if reason:
            return reason
        history = state.read_records(sd)
        n = 1 + sum(1 for h in history if h.get("night") == night)
        state.write_status(sd, round=n, phase="round")
        try:
            record = run_round(cfg, night, branch, n, history)
        except NightOverError as exc:
            spent = cfg.ledger.spent - before
            state.append_record(sd, {**_record(night, n, stage="limit", reason=str(exc), cost_usd=spent), "ended_at": state.now_iso()})
            state.write_status(sd, cost_usd=round(cfg.ledger.spent, 4))
            return str(exc)
        except Exception as exc:  # noqa: BLE001 - one broken round must not lose the report
            record = _record(night, n, stage="error", reason=f"{type(exc).__name__}: {exc}",
                             cost_usd=cfg.ledger.spent - before)
        record = {**record, "ended_at": state.now_iso()}
        state.append_record(sd, record)
        update_backlog(cfg, record, history)
        rounds += 1
        rejections = 0 if record.get("landed") else rejections + 1
        status = state.write_status(sd, cost_usd=round(cfg.ledger.spent, 4))
        state.write_report(sd, status, cfg.repo)
        if record.get("done"):
            return "the backlog is empty and the planner found nothing worth doing"
        if record["stage"] == "error":
            return f"error: {record['reason']}"
