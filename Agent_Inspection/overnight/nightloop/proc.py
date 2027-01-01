"""Subprocess helpers: git, shell gates, process liveness, keep-awake."""
from __future__ import annotations

import os
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

TAIL_CHARS = 6000


@dataclass(frozen=True)
class Proc:
    code: int
    out: str

    @property
    def ok(self) -> bool:
        return self.code == 0

    @property
    def tail(self) -> str:
        return self.out[-TAIL_CHARS:]


def _decode(data: bytes | None) -> str:
    return (data or b"").decode("utf-8", errors="replace")


KILL_GRACE_S = 30
# The app starts the loop without a console, so Windows would open a visible one for every step,
# and closing that window kills the step (exit 0xC000013A). 0 on other systems.
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

# Variables agents and gates may see. Everything else (tokens, keys, cloud credentials) is dropped.
ENV_KEYS = {
    "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR",
    "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
    "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES", "USERNAME", "USER",
    "LOGNAME", "SHELL", "LANG", "TERM", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
    "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
}
ENV_PREFIXES = ("ANTHROPIC_", "CLAUDE_", "LC_", "NVM_", "VOLTA_")


def safe_env(extra: dict[str, object] | None = None) -> dict[str, str]:
    """An allowlisted copy of the environment plus the config's explicit "env" entries."""
    kept = {k: v for k, v in os.environ.items()
            if k.upper() in ENV_KEYS or k.upper().startswith(ENV_PREFIXES)}
    return {**kept, **{str(k): str(v) for k, v in (extra or {}).items()}}


def _kill_tree(proc: subprocess.Popen[bytes]) -> None:
    """Kills the process and everything it started (a plain kill leaves node/vitest children holding pipes)."""
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True, check=False,
                       creationflags=NO_WINDOW)
    else:
        import signal
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            proc.kill()


def run(args: list[str] | str, cwd: Path, *, timeout: float | None = None, shell: bool = False,
        stdin: str | None = None, env: dict[str, str] | None = None) -> Proc:
    """Runs a command, merging stderr into stdout. A timeout kills the whole tree and returns code 124."""
    group = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | NO_WINDOW} if sys.platform == "win32"
             else {"start_new_session": True})
    try:
        proc = subprocess.Popen(
            args, cwd=str(cwd), shell=shell, stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, **group,
        )
    except OSError as exc:
        return Proc(127, f"[could not start {args!r}: {exc}]")
    data = stdin.encode("utf-8") if stdin is not None else None
    try:
        out, _ = proc.communicate(input=data, timeout=timeout)
        return Proc(proc.returncode, _decode(out))
    except subprocess.TimeoutExpired:
        _kill_tree(proc)
        try:
            out, _ = proc.communicate(timeout=KILL_GRACE_S)
        except subprocess.TimeoutExpired:
            out = b""
        return Proc(124, _decode(out) + f"\n[timed out after {timeout}s; process tree killed]")


def git(repo: Path, *args: str, timeout: float = 300) -> Proc:
    return run(["git", "-C", str(repo), *args], cwd=repo, timeout=timeout)


def git_ok(repo: Path, *args: str) -> str:
    result = git(repo, *args)
    if not result.ok:
        raise RuntimeError(f"git {' '.join(args)} failed (exit {result.code}): {result.tail.strip()}")
    return result.out.strip()


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform == "win32":
        import ctypes
        kernel = ctypes.windll.kernel32
        handle = kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            kernel.GetExitCodeProcess(handle, ctypes.byref(code))
            return code.value == 259  # STILL_ACTIVE
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def keep_awake(on: bool) -> None:
    """Stops Windows from sleeping while the loop runs. A no-op elsewhere."""
    if sys.platform != "win32":
        return
    import ctypes
    es_continuous, es_system_required = 0x80000000, 0x00000001
    flags = es_continuous | es_system_required if on else es_continuous
    ctypes.windll.kernel32.SetThreadExecutionState(flags)


def link_dir(source: Path, target: Path) -> None:
    """Links target -> source (a junction on Windows, so no admin rights are needed)."""
    if target.exists() or not source.is_dir():
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        import _winapi
        _winapi.CreateJunction(str(source), str(target))
    else:
        os.symlink(source, target, target_is_directory=True)


def unlink_dir(target: Path) -> None:
    """Removes a link made by link_dir without touching what it points at."""
    if os.path.islink(target) or _is_junction(target):
        os.unlink(target) if os.path.islink(target) else os.rmdir(target)


def _is_junction(path: Path) -> bool:
    is_junction = getattr(os.path, "isjunction", None)
    if is_junction is not None:
        return bool(is_junction(path))
    try:
        return bool(os.lstat(path).st_file_attributes & 0x400)  # FILE_ATTRIBUTE_REPARSE_POINT
    except (OSError, AttributeError):
        return False
