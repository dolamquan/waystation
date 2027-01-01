"""Git plumbing for one round: the night branch, a throwaway worktree, the gate, landing."""
from __future__ import annotations

import fnmatch
import re
import shutil
from dataclasses import dataclass
from pathlib import Path

from .config import Config
from .proc import git, git_ok, link_dir, run, safe_env, unlink_dir

# Loop state, linked dependencies, and artifacts that running gates leaves behind; none of it may be committed.
EXCLUDES = (".arena/", ".overnight/", "node_modules", "__pycache__/", "*.py[cod]", ".pytest_cache/",
            "coverage/", ".vite/", "*.tsbuildinfo")
FALLBACK_IDENTITY = ("-c", "user.name=overnight-loop", "-c", "user.email=overnight-loop@localhost")


@dataclass(frozen=True)
class Worktree:
    path: Path
    branch: str
    base_sha: str


@dataclass(frozen=True)
class GateResult:
    ok: bool
    reason: str
    files: tuple[str, ...]
    output: str
    fixable: bool = True  # False: do not run another agent in this worktree; reject outright


def ensure_excludes(repo: Path) -> None:
    exclude = Path(git_ok(repo, "rev-parse", "--git-common-dir"))
    exclude = (exclude if exclude.is_absolute() else repo / exclude) / "info" / "exclude"
    exclude.parent.mkdir(parents=True, exist_ok=True)
    current = exclude.read_text(encoding="utf-8") if exclude.exists() else ""
    missing = [line for line in EXCLUDES if line not in current.splitlines()]
    if missing:
        exclude.write_text(current.rstrip("\n") + ("\n" if current else "") + "\n".join(missing) + "\n", encoding="utf-8")


def prepare_night_branch(cfg: Config, branch: str) -> str:
    """Checks out the night branch, created from or rebased onto the base. Returns an error or ''."""
    repo = cfg.repo
    ensure_excludes(repo)
    if git_ok(repo, "status", "--porcelain"):
        return f"the loop's clone {repo} has uncommitted changes; commit or discard them first"
    if cfg["fetch"]:
        fetched = git(repo, "fetch", "--quiet", "origin")
        if not fetched.ok:
            return f"git fetch failed: {fetched.tail.strip()}"
    base = cfg["base_ref"]
    if not git(repo, "rev-parse", "--verify", "--quiet", base).ok:
        return f"base ref {base!r} does not exist in {repo}"
    if git(repo, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}").ok:
        git_ok(repo, "checkout", "--quiet", branch)
        rebased = git(repo, "rebase", "--quiet", base)
        if not rebased.ok:
            git(repo, "rebase", "--abort")
            return f"could not rebase {branch} onto {base}: resolve it by hand ({rebased.tail.strip()[:300]})"
    else:
        git_ok(repo, "checkout", "--quiet", "-b", branch, base)
    return ""


def create_worktree(cfg: Config, night_branch: str, round_id: str) -> Worktree:
    path = cfg.state_dir / "worktrees" / round_id
    branch = f"{night_branch}-{round_id}"
    if path.exists():
        remove_worktree(cfg, Worktree(path, branch, ""))
    git(cfg.repo, "branch", "-D", branch)
    git_ok(cfg.repo, "worktree", "add", "--quiet", "-b", branch, str(path), night_branch)
    for rel in cfg["link_dirs"]:
        source, target = _link_pair(cfg, rel)
        link_dir(source, path / target)
    return Worktree(path, branch, git_ok(path, "rev-parse", "HEAD"))


def _link_pair(cfg: Config, entry: object) -> tuple[Path, str]:
    if isinstance(entry, dict):
        return Path(str(entry["from"])).expanduser(), str(entry["to"])
    return cfg.repo / str(entry), str(entry)


def remove_worktree(cfg: Config, wt: Worktree) -> None:
    for rel in cfg["link_dirs"]:
        unlink_dir(wt.path / _link_pair(cfg, rel)[1])
    git(cfg.repo, "worktree", "remove", "--force", str(wt.path))
    if wt.path.exists():
        shutil.rmtree(wt.path, ignore_errors=True)
    git(cfg.repo, "worktree", "prune")
    git(cfg.repo, "branch", "-D", wt.branch)


def changed_files(wt: Worktree) -> list[tuple[str, str]]:
    """(status letter, path) for everything changed since the round began, staged.

    Uses -z so unusual file names come back verbatim instead of C-quoted.
    """
    git_ok(wt.path, "add", "-A")
    out = git(wt.path, "diff", "--cached", "--name-status", "--no-renames", "-z", wt.base_sha)
    if not out.ok:
        raise RuntimeError(f"git diff failed: {out.tail.strip()}")
    parts = out.out.split("\0")
    return [(status[:1], path) for status, path in zip(parts[0::2], parts[1::2]) if status and path]


def _matches(path: str, patterns: list[str]) -> bool:
    return any(fnmatch.fnmatch(path, p) for p in patterns)


def protected_violations(cfg: Config, rows: list[tuple[str, str]]) -> list[str]:
    """Existing protected files that were modified, retyped or deleted. Adding new tests is fine."""
    return [path for status, path in rows if status in ("M", "D", "T") and _matches(path, cfg["protected"])]


def forbidden_violations(cfg: Config, rows: list[tuple[str, str]]) -> list[str]:
    """Files that may not be touched at all, not even created (agent settings, CI, gate config)."""
    return [path for _, path in rows if _matches(path, cfg["forbidden"])]


CHANGED = "{changed}"
UNSAFE_NAME = re.compile(r'["\'`$%!^&|<>;()\r\n\t\\]')


class UnsafeFileName(ValueError):
    """A changed file's name could change the meaning of a shell command."""


def _workdir_prefix(cfg: Config) -> str:
    return "" if cfg["workdir"] in ("", ".") else cfg["workdir"].strip("/").replace("\\", "/") + "/"


def _changed_arg(cfg: Config, rows: list[tuple[str, str]]) -> str:
    """Changed, still-existing files under the workdir, relative to it, as ./-prefixed quoted args."""
    prefix = _workdir_prefix(cfg)
    paths = [path[len(prefix):] for status, path in rows if status != "D" and path.startswith(prefix)]
    unsafe = [p for p in paths if UNSAFE_NAME.search(p)]
    if unsafe:
        raise UnsafeFileName(", ".join(repr(p) for p in unsafe[:5]))
    return " ".join(f'"./{p}"' for p in paths)


def _in_workdir(cfg: Config, rows: list[tuple[str, str]]) -> list[str]:
    """Changed paths under the workdir, relative to it."""
    prefix = _workdir_prefix(cfg)
    return [path[len(prefix):] for _, path in rows if path.startswith(prefix)]


def _unchecked(cfg: Config, rows: list[tuple[str, str]], checked: set[str]) -> list[str]:
    """Changed files no gate looked at, apart from plain text and styling. Gates never see outside the workdir."""
    prefix = _workdir_prefix(cfg)
    seen = {prefix + path for path in checked}
    return [path for _, path in rows if path not in seen and not _matches(path, cfg["unchecked_ok"])]


def run_gates(cfg: Config, cwd: Path, rows: list[tuple[str, str]] | None) -> tuple[bool, str, str]:
    """Runs every gate in cwd. rows=None is the baseline run, which skips {changed} gates."""
    outputs: list[str] = []
    checked: set[str] = set()
    # Python caches bytecode by size and whole-second time, so a quick fix could be tested against the old code.
    env = safe_env({"PYTHONDONTWRITEBYTECODE": "1", **cfg["env"]})
    for gate in cfg["gates"]:
        name, cmd = gate.get("name") or gate["cmd"], gate["cmd"]
        if CHANGED in cmd:
            changed = _changed_arg(cfg, rows) if rows is not None else ""
            if not changed:
                outputs.append(f"--- {name}: skipped (no changed files for it) ---")
                continue
            cmd = cmd.replace(CHANGED, changed)
        proc = run(cmd, cwd, timeout=cfg["gate_timeout_s"], shell=True, env=env)
        checked |= {p for p in _in_workdir(cfg, rows or []) if _matches(p, gate.get("covers") or ["*"])}
        outputs.append(f"--- {name} (exit {proc.code}) ---\n{proc.tail}")
        if not proc.ok:
            return False, f"gate failed: {name}", "\n".join(outputs)
    unchecked = _unchecked(cfg, rows or [], checked)
    if unchecked:
        return False, "no gate checks these files: " + ", ".join(unchecked[:10]), "\n".join(outputs)
    return True, "all gates passed", "\n".join(outputs)


def run_gate(cfg: Config, wt: Worktree) -> GateResult:
    rows = changed_files(wt)
    files = tuple(path for _, path in rows)
    if not rows:
        return GateResult(False, "no changes were made", files, "")
    forbidden = forbidden_violations(cfg, rows)
    if forbidden:
        return GateResult(False, "touched forbidden files: " + ", ".join(forbidden), files, "", fixable=False)
    tampered = protected_violations(cfg, rows)
    if tampered:
        return GateResult(False, "changed protected files: " + ", ".join(tampered), files, "")
    try:
        ok, reason, output = run_gates(cfg, wt.path / cfg["workdir"], rows)
    except UnsafeFileName as exc:
        return GateResult(False, f"unsafe file names: {exc}", files, "", fixable=False)
    return GateResult(ok, reason, files, output)


def diff_text(wt: Worktree) -> str:
    git_ok(wt.path, "add", "-A")
    return git(wt.path, "diff", "--cached", wt.base_sha).out


def land(cfg: Config, wt: Worktree, night_branch: str, message: str) -> str:
    """Commits the worktree and fast-forwards the night branch to it. Returns the commit sha."""
    git_ok(wt.path, "add", "-A")
    identity = () if git(wt.path, "config", "user.email").out.strip() else FALLBACK_IDENTITY
    git_ok(wt.path, *identity, "commit", "--quiet", "-m", message)
    sha = git_ok(wt.path, "rev-parse", "HEAD")
    current = git_ok(cfg.repo, "rev-parse", "--abbrev-ref", "HEAD")
    if current != night_branch:
        raise RuntimeError(f"the clone is on {current}, expected {night_branch}")
    git_ok(cfg.repo, "merge", "--quiet", "--ff-only", wt.branch)
    return sha
