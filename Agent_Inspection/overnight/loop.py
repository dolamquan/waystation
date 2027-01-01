"""Overnight improvement loop.

  python loop.py init   --source <your repo> --dest <loop clone> [--workdir sub/dir] [--gate CMD ...]
  python loop.py run    --state <loop clone>/.overnight
  python loop.py status --state <loop clone>/.overnight
  python loop.py stop   --state <loop clone>/.overnight      (stops after the current round)
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from nightloop import state  # noqa: E402
from nightloop.config import CONFIG_NAME, ConfigError, load_config  # noqa: E402
from nightloop.proc import git  # noqa: E402
from nightloop.runner import run_night  # noqa: E402

TEMPLATES = Path(__file__).resolve().parent / "templates"
STATE_DIR = ".overnight"


def default_gates(project: Path) -> list[dict[str, str]]:
    try:
        pkg = json.loads((project / "package.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    scripts, deps = pkg.get("scripts", {}), {**pkg.get("dependencies", {}), **pkg.get("devDependencies", {})}
    gates = []
    if "typecheck" in scripts:
        gates.append({"name": "typecheck", "cmd": "npm run typecheck"})
    if "vitest" in deps:
        gates.append({"name": "related tests", "cmd": "npx vitest related --run --passWithNoTests {changed}"})
    elif "test" in scripts:
        gates.append({"name": "tests", "cmd": "npm test"})
    return gates


def cmd_init(args: argparse.Namespace) -> int:
    source, dest = Path(args.source).resolve(), Path(args.dest).resolve()
    if not (source / ".git").exists():
        print(f"{source} is not a git repository", file=sys.stderr)
        return 2
    if dest.exists() and any(dest.iterdir()):
        print(f"{dest} already exists and is not empty", file=sys.stderr)
        return 2
    cloned = git(source, "clone", "--quiet", str(source), str(dest), timeout=1800)
    if not cloned.ok:
        print(cloned.tail, file=sys.stderr)
        return 1
    # origin is your own repo: fetching from it is fine, pushing to it never is.
    git(dest, "remote", "set-url", "--push", "origin", "PUSH-DISABLED-BY-OVERNIGHT-LOOP")
    sd = dest / STATE_DIR
    sd.mkdir()
    gates = [{"name": g, "cmd": g} for g in args.gate] if args.gate else default_gates(source / args.workdir)
    links = []
    modules = source / args.workdir / "node_modules"
    if modules.is_dir():
        links.append({"from": str(modules), "to": str(Path(args.workdir) / "node_modules").replace("\\", "/")})
    config = {"repo": str(dest), "workdir": args.workdir, "base_ref": f"origin/{args.base}", "fetch": True,
              "gates": gates, "link_dirs": links}
    (sd / CONFIG_NAME).write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    for name in ("GOALS.md", "BACKLOG.md"):
        shutil.copyfile(TEMPLATES / name, sd / name)
    print(f"Loop clone ready: {dest}\nState folder:     {sd}\n")
    print(f"Next: edit {sd / 'GOALS.md'} and {sd / 'BACKLOG.md'}, check the gates in {sd / CONFIG_NAME},")
    print(f"then run:  python \"{Path(__file__).resolve()}\" run --state \"{sd}\"")
    if not gates:
        print("\nNo gates were detected. Add at least one to overnight.json before running.", file=sys.stderr)
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    try:
        cfg = load_config(args.state)
        reason = run_night(cfg, night=args.night, keep_stop=args.keep_stop)
    except (ConfigError, state.LockedError) as exc:
        print(f"overnight: {exc}", file=sys.stderr)
        return 2
    print(f"overnight: stopped: {reason}\nreport: {Path(args.state).resolve() / state.REPORT}")
    return 1 if reason.startswith("error") else 0


def cmd_status(args: argparse.Namespace) -> int:
    sd = Path(args.state).resolve()
    print(json.dumps(state.read_json(sd / state.STATUS), indent=2))
    report = sd / state.REPORT
    if report.is_file():
        print(f"\nreport: {report}")
    return 0


def cmd_stop(args: argparse.Namespace) -> int:
    sd = Path(args.state).resolve()
    (sd / state.STOP).write_text(state.now_iso(), encoding="utf-8")
    print("overnight: will stop after the current round")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Overnight improvement loop")
    sub = parser.add_subparsers(dest="command", required=True)
    init = sub.add_parser("init", help="clone a repo for the loop and write its state folder")
    init.add_argument("--source", required=True)
    init.add_argument("--dest", required=True)
    init.add_argument("--workdir", default=".")
    init.add_argument("--base", default="main")
    init.add_argument("--gate", action="append", default=[])
    for name in ("run", "status", "stop"):
        p = sub.add_parser(name)
        p.add_argument("--state", required=True)
        if name == "run":
            p.add_argument("--night", default=None, help="night id, default today's date")
            p.add_argument("--keep-stop", action="store_true", help="honour a STOP file that already exists")
    args = parser.parse_args(argv)
    return {"init": cmd_init, "run": cmd_run, "status": cmd_status, "stop": cmd_stop}[args.command](args)


if __name__ == "__main__":
    sys.exit(main())
