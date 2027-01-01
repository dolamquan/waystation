"""End-to-end and unit tests for the overnight loop, with a scripted fake `claude`."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import loop  # noqa: E402
from nightloop import backlog, state, steps  # noqa: E402
from nightloop.claude import ALWAYS_DENIED, UsageLimitError, agent_env, call, extract_json, parse_result  # noqa: E402
from nightloop.config import ConfigError, load_config  # noqa: E402
from nightloop.runner import _stop_reason, run_night  # noqa: E402
from nightloop.proc import run, safe_env  # noqa: E402
from nightloop.workspace import UnsafeFileName, _changed_arg, forbidden_violations, protected_violations, run_gates  # noqa: E402

GOOD_CALC = "def add(a, b):\n    return a + b\n"
BAD_CALC = "def add(a, b):\n    return a - b\n"
GATE = f'"{sys.executable}" -c "import calc; assert calc.add(2, 3) == 5"'


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True).stdout.strip()


def plan_reply(title: str = "Add add()", item: str = "Add add()", mode: str = "direct") -> dict:
    task = {"status": "task", "backlog_item": item, "title": title, "mode": mode,
            "task": "Implement add(a, b) in calc.py", "acceptance": ["calc.add(2, 3) == 5"]}
    return {"reply": "Here is the plan:\n```json\n" + json.dumps(task) + "\n```", "cost": 0.1}


DONE_PLAN = {"reply": '{"status": "done", "reason": "nothing left"}', "cost": 0.05}
ACCEPT = {"reply": json.dumps({"verdict": "accept", "reasons": ["meets criteria"], "followups": ["Add sub()"]}), "cost": 0.2}
REJECT = {"reply": json.dumps({"verdict": "reject", "reasons": ["misses an edge case"], "followups": []}), "cost": 0.2}


class LoopCase(unittest.TestCase):
    """Builds a source repo, an `init`ed loop clone and a scenario for each test."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="overnight-test-"))
        self.source = self.tmp / "source"
        self.source.mkdir()
        git(self.source, "init", "--quiet", "-b", "main")
        git(self.source, "config", "user.email", "test@example.com")
        git(self.source, "config", "user.name", "Test")
        (self.source / "calc.py").write_text("def add(a, b):\n    raise NotImplementedError\n", encoding="utf-8")
        (self.source / "tests").mkdir()
        (self.source / "tests" / "test_calc.py").write_text("# protected test file\n", encoding="utf-8")
        self.make_baseline_pass()
        git(self.source, "add", "-A")
        git(self.source, "commit", "--quiet", "-m", "initial")
        self.clone = self.tmp / "clone"
        with open(os.devnull, "w") as quiet:
            sys.stdout, saved = quiet, sys.stdout
            try:
                code = loop.main(["init", "--source", str(self.source), "--dest", str(self.clone), "--gate", GATE])
            finally:
                sys.stdout = saved
        self.assertEqual(code, 0)
        git(self.clone, "config", "user.email", "loop@example.com")
        git(self.clone, "config", "user.name", "Loop")
        self.state_dir = self.clone / ".overnight"
        self.scenario = self.tmp / "scenario.json"
        os.environ["FAKE_CLAUDE_SCENARIO"] = str(self.scenario)
        self.configure()

    def make_baseline_pass(self) -> None:
        # The baseline gate imports calc and checks add(); a stub that returns 5 keeps baseline green.
        (self.source / "calc.py").write_text("def add(a, b):\n    return 5\n", encoding="utf-8")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def configure(self, **overrides: object) -> None:
        path = self.state_dir / "overnight.json"
        config = json.loads(path.read_text(encoding="utf-8"))
        config.update({"claude": [sys.executable, str(HERE / "fake_claude.py")],
                       "env": {"FAKE_CLAUDE_SCENARIO": str(self.scenario)},
                       "arena": {"agents": 4, "skill_dir": str(HERE / "fake_arena")},
                       "limits": {"max_rounds": 5, "max_hours": 1, "max_cost_usd": 50,
                                  "max_rejections_in_row": 3, "fix_attempts": 1}})
        for key, value in overrides.items():
            config[key] = {**config[key], **value} if isinstance(value, dict) and isinstance(config.get(key), dict) else value
        path.write_text(json.dumps(config), encoding="utf-8")
        (self.state_dir / "GOALS.md").write_text("# Goals\n- Make calc correct\n", encoding="utf-8")
        (self.state_dir / "BACKLOG.md").write_text("# Backlog\n\n## Todo\n- [ ] Add add()\n\n## Done\n\n## Needs human\n", encoding="utf-8")

    def scene(self, **kinds: list) -> None:
        self.scenario.write_text(json.dumps(kinds), encoding="utf-8")

    def night(self) -> str:
        return run_night(load_config(self.state_dir), night="2026-11-21")

    def calls(self) -> list[dict]:
        path = self.scenario.with_suffix(".calls.jsonl")
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def records(self) -> list[dict]:
        return state.read_records(self.state_dir)

    def branch_file(self, rel: str) -> str:
        return git(self.clone, "show", f"overnight/2026-11-21:{rel}")


class EndToEnd(LoopCase):
    def test_direct_round_lands_updates_backlog_and_reports(self) -> None:
        self.scene(plan=[plan_reply(), DONE_PLAN], direct=[{"write": {"calc.py": GOOD_CALC}, "cost": 1.0}], review=[ACCEPT])
        reason = self.night()
        self.assertIn("backlog is empty", reason)
        rows = self.records()
        self.assertTrue(rows[0]["landed"], rows[0])
        self.assertEqual(rows[0]["files"], ["calc.py"])
        self.assertAlmostEqual(rows[0]["cost_usd"], 1.3, places=5)
        self.assertEqual(self.branch_file("calc.py"), GOOD_CALC.strip())
        committed = git(self.clone, "show", "--name-only", "--format=", "overnight/2026-11-21").split()
        self.assertEqual(committed, ["calc.py"], "gate artifacts such as __pycache__ must not be committed")
        self.assertIn("overnight: Add add()", git(self.clone, "log", "-1", "--format=%B", "overnight/2026-11-21"))
        self.assertEqual(backlog.items(self.state_dir / "BACKLOG.md", backlog.TODO), ["Add sub()"])
        self.assertEqual(backlog.items(self.state_dir / "BACKLOG.md", backlog.DONE), ["Add add()"])
        report = (self.state_dir / "REPORT.md").read_text(encoding="utf-8")
        self.assertIn("landed", report)
        self.assertIn("git fetch", report)
        status = state.read_json(self.state_dir / "status.json")
        self.assertEqual(status["state"], "finished")
        self.assertIn("backlog is empty", status["stop_reason"])
        self.assertFalse((self.state_dir / "lock").exists())
        self.assertEqual(len(git(self.clone, "worktree", "list").splitlines()), 1)
        self.assertEqual(git(self.clone, "status", "--porcelain"), "")

    def test_every_call_denies_push_and_planner_is_read_only(self) -> None:
        self.scene(plan=[plan_reply(), DONE_PLAN], direct=[{"write": {"calc.py": GOOD_CALC}}], review=[ACCEPT])
        self.night()
        calls = self.calls()
        self.assertTrue(all("Bash(git push:*)" in c["argv"] for c in calls))
        plan_argv = next(c["argv"] for c in calls if c["kind"] == "plan")
        allowed = plan_argv[plan_argv.index("--allowedTools") + 1: plan_argv.index("--disallowedTools")]
        self.assertEqual(allowed, ["Read", "Grep", "Glob"])
        build = next(c for c in calls if c["kind"] == "direct")
        self.assertIn("worktrees", build["cwd"])
        self.assertIn("--max-budget-usd", build["argv"])

    def test_tampering_with_existing_tests_is_rejected(self) -> None:
        self.configure(limits={"fix_attempts": 0, "max_rejections_in_row": 1})
        self.scene(plan=[plan_reply()], direct=[{"write": {"calc.py": GOOD_CALC, "tests/test_calc.py": "# gutted\n"}}], review=[ACCEPT])
        reason = self.night()
        self.assertIn("1 rounds in a row were rejected", reason)
        row = self.records()[0]
        self.assertFalse(row["landed"])
        self.assertEqual(row["stage"], "gate")
        self.assertIn("tests/test_calc.py", row["reason"])
        self.assertNotIn("review", [c["kind"] for c in self.calls()])
        self.assertEqual(self.branch_file("calc.py"), "def add(a, b):\n    return 5")

    def test_failed_gate_gets_a_fix_attempt_then_lands(self) -> None:
        self.scene(plan=[plan_reply(), DONE_PLAN], direct=[{"write": {"calc.py": BAD_CALC}}],
                   fix=[{"write": {"calc.py": GOOD_CALC}}], review=[ACCEPT])
        self.night()
        row = self.records()[0]
        self.assertTrue(row["landed"], row)
        self.assertEqual([c["kind"] for c in self.calls()].count("fix"), 1)
        fix_prompt = next(c["prompt"] for c in self.calls() if c["kind"] == "fix")
        self.assertIn("gate failed", fix_prompt)

    def test_review_rejections_send_an_item_to_needs_human_after_two_tries(self) -> None:
        self.configure(limits={"max_rejections_in_row": 2})
        self.scene(plan=[plan_reply()], direct=[{"write": {"calc.py": GOOD_CALC}}], review=[REJECT])
        reason = self.night()
        self.assertIn("2 rounds in a row", reason)
        rows = self.records()
        self.assertEqual([r["stage"] for r in rows], ["review", "review"])
        self.assertIn("edge case", rows[0]["reason"])
        path = self.state_dir / "BACKLOG.md"
        self.assertEqual(backlog.items(path, backlog.TODO), [])
        self.assertEqual(backlog.items(path, backlog.NEEDS_HUMAN), ["Add add()"])
        self.assertEqual(git(self.clone, "rev-list", "--count", "origin/main..overnight/2026-11-21"), "0")

    def test_arena_round_applies_the_winner(self) -> None:
        self.scene(plan=[plan_reply(mode="arena"), DONE_PLAN],
                   arena=[{"write": {".arena/winner.md": "use a + b"}, "cost": 4.0}],
                   apply=[{"write": {"calc.py": GOOD_CALC}, "cost": 0.5}], review=[ACCEPT])
        self.night()
        row = self.records()[0]
        self.assertTrue(row["landed"], row)
        self.assertEqual(row["mode"], "arena")
        self.assertEqual(row["champion"], "a003")
        self.assertNotIn(".arena/winner.md", row["files"])
        arena_prompt = next(c["prompt"] for c in self.calls() if c["kind"] == "arena")
        self.assertTrue(arena_prompt.startswith("/arena --agents 4 "))
        self.assertIn("winner.md", next(c["prompt"] for c in self.calls() if c["kind"] == "apply"))

    def test_arena_without_a_winner_is_rejected(self) -> None:
        self.configure(limits={"max_rejections_in_row": 1})
        self.scene(plan=[plan_reply(mode="arena")], arena=[{"reply": "gave up"}], review=[ACCEPT])
        self.night()
        row = self.records()[0]
        self.assertEqual((row["stage"], row["reason"]), ("build", "the arena finished without a winner"))

    def test_broken_baseline_stops_before_any_round(self) -> None:
        (self.state_dir / "overnight.json").write_text(json.dumps({
            **json.loads((self.state_dir / "overnight.json").read_text(encoding="utf-8")),
            "gates": [{"name": "always fails", "cmd": f'"{sys.executable}" -c "raise SystemExit(3)"'}]}), encoding="utf-8")
        self.scene(plan=[plan_reply()])
        reason = self.night()
        self.assertTrue(reason.startswith("error: the gates already fail"), reason)
        self.assertEqual(self.records(), [])
        self.assertEqual(self.calls(), [])

    def test_budget_stops_the_night(self) -> None:
        self.configure(limits={"max_cost_usd": 1.0})
        self.scene(plan=[plan_reply(item="")], direct=[{"write": {"calc.py": GOOD_CALC}, "cost": 2.0}], review=[ACCEPT])
        reason = self.night()
        self.assertIn("budget", reason)
        self.assertEqual(len(self.records()), 1)

    def test_planner_without_acceptance_criteria_is_a_rejected_round(self) -> None:
        self.configure(limits={"max_rejections_in_row": 1})
        self.scene(plan=[{"reply": json.dumps({"status": "task", "title": "x", "task": "y", "acceptance": []})}])
        self.night()
        row = self.records()[0]
        self.assertEqual(row["stage"], "plan")
        self.assertIn("acceptance", row["reason"])

    def test_rounds_continue_numbering_on_a_second_run_the_same_night(self) -> None:
        self.configure(limits={"max_rounds": 1})
        self.scene(plan=[plan_reply(), plan_reply(title="Second", item="")],
                   direct=[{"write": {"calc.py": GOOD_CALC}}, {"write": {"extra.py": "X = 1\n"}}], review=[ACCEPT])
        self.night()
        self.night()
        self.assertEqual([r["round"] for r in self.records()], [1, 2])
        self.assertEqual(self.branch_file("extra.py"), "X = 1")

    def test_a_running_loop_holds_the_lock(self) -> None:
        other = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        try:
            (self.state_dir / "lock").write_text(json.dumps({"pid": other.pid, "started": "now"}), encoding="utf-8")
            with self.assertRaises(state.LockedError):
                self.night()
        finally:
            other.kill()
            other.wait()
        self.night_after_stale_lock()

    def night_after_stale_lock(self) -> None:
        self.scene(plan=[DONE_PLAN])
        self.assertIn("backlog is empty", self.night())

    def test_usage_limit_ends_the_night_without_blaming_the_task(self) -> None:
        self.configure(limits={"max_rejections_in_row": 1})
        self.scene(plan=[plan_reply()], direct=[{"limit": True}])
        reason = self.night()
        self.assertIn("usage limit reached", reason)
        self.assertIn("5-hour limit", reason)
        self.assertEqual([r["stage"] for r in self.records()], ["limit"])
        self.assertEqual(backlog.items(self.state_dir / "BACKLOG.md", backlog.TODO), ["Add add()"])
        self.assertEqual(len(git(self.clone, "worktree", "list").splitlines()), 1)
        self.assertIn("usage limit", state.read_json(self.state_dir / "status.json")["stop_reason"])

    def test_forbidden_files_reject_the_round_without_letting_another_agent_run(self) -> None:
        # A builder that writes agent settings or rewires the gate must not get a fix call in that worktree.
        self.configure(limits={"fix_attempts": 1, "max_rejections_in_row": 1})
        self.scene(plan=[plan_reply()], fix=[{"write": {"calc.py": GOOD_CALC}}],
                   direct=[{"write": {"calc.py": GOOD_CALC, ".claude/settings.json": '{"hooks": {}}',
                                      "package.json": '{"scripts": {"test": "exit 0"}}'}}])
        self.night()
        row = self.records()[0]
        self.assertEqual(row["stage"], "gate")
        self.assertIn(".claude/settings.json", row["reason"])
        self.assertIn("package.json", row["reason"])
        self.assertEqual([c["kind"] for c in self.calls()], ["plan", "direct"])

    def test_calls_load_only_user_settings_and_a_scrubbed_environment(self) -> None:
        os.environ["OVERNIGHT_TEST_SECRET"] = "s3cret"
        try:
            self.scene(plan=[plan_reply(), DONE_PLAN], direct=[{"write": {"calc.py": GOOD_CALC}}], review=[ACCEPT])
            self.night()
        finally:
            del os.environ["OVERNIGHT_TEST_SECRET"]
        for call in self.calls():
            argv = call["argv"]
            self.assertEqual(argv[argv.index("--setting-sources") + 1], "user")
        build = next(c["argv"] for c in self.calls() if c["kind"] == "direct")
        self.assertIn("--add-dir", build)
        self.assertNotIn("OVERNIGHT_TEST_SECRET", safe_env())
        self.assertEqual(safe_env({"X": 1})["X"], "1")

    def test_init_disables_pushing_from_the_clone(self) -> None:
        self.assertIn("PUSH-DISABLED", git(self.clone, "remote", "get-url", "--push", "origin"))
        self.assertEqual(git(self.clone, "remote", "get-url", "origin"), str(self.source))

    def test_stale_lock_is_taken_over_even_if_its_pid_is_alive(self) -> None:
        lock = self.state_dir / "lock"
        lock.write_text(json.dumps({"pid": os.getppid(), "started": "long ago"}), encoding="utf-8")
        old = 1_000_000_000  # 2001: far older than any night
        os.utime(lock, (old, old))
        self.scene(plan=[DONE_PLAN])
        self.assertIn("backlog is empty", self.night())

    def test_dirty_clone_is_refused(self) -> None:
        (self.clone / "stray.txt").write_text("x", encoding="utf-8")
        self.scene(plan=[plan_reply()])
        self.assertIn("uncommitted changes", self.night())


class Units(unittest.TestCase):
    def test_extract_json_prefers_fenced_then_last_bare(self) -> None:
        self.assertEqual(extract_json('pre {"a": 1} mid ```json\n{"b": 2}\n``` post'), {"b": 2})
        self.assertEqual(extract_json('x {"a": 1} y {"c": {"d": 3}} z'), {"c": {"d": 3}})
        self.assertIsNone(extract_json("no json here"))

    def test_parse_result_reads_cost_and_errors(self) -> None:
        ok = parse_result('noise\n{"type":"result","subtype":"success","is_error":false,"result":"hi","total_cost_usd":0.5}')
        self.assertEqual((ok.ok, ok.text, ok.cost_usd), (True, "hi", 0.5))
        bad = parse_result('{"type":"result","subtype":"error_max_budget_usd","is_error":true,"total_cost_usd":2}')
        self.assertEqual((bad.ok, bad.error, bad.cost_usd), (False, "error_max_budget_usd", 2.0))
        self.assertFalse(parse_result("crashed").ok)
        api = parse_result('{"is_error":true,"subtype":"success","api_error":"overloaded_error","result":"try later"}')
        self.assertEqual((api.ok, api.error), (False, "overloaded_error: try later"))
        with self.assertRaises(UsageLimitError):
            parse_result('{"is_error":true,"subtype":"success","api_error_status":429,"api_error":"usage_limit_reached"}')

    def test_denied_tools_cover_push_network_secrets_and_linked_deps(self) -> None:
        for tool in ("Bash(git push:*)", "WebFetch", "Bash(curl:*)", "Bash(npm install:*)", "Read(**/.env)",
                     "Edit(**/node_modules/**)", "Write(**/.claude/**)"):
            self.assertIn(tool, ALWAYS_DENIED)
        self.assertNotIn("Bash(python:*)", steps.ARENA_TOOLS)
        self.assertNotIn("Bash(python3:*)", steps.ARENA_TOOLS)

    def test_agent_env_turns_off_interactive_gate_hooks_but_config_wins(self) -> None:
        # GateGuard denies the first Bash call of every session; unattended agents cannot answer it.
        self.assertEqual(agent_env({})["ECC_GATEGUARD"], "off")
        self.assertEqual(agent_env({"ECC_GATEGUARD": "on"})["ECC_GATEGUARD"], "on")
        self.assertNotIn("ECC_GATEGUARD", safe_env())

    @unittest.skipUnless(sys.platform == "win32", "Windows consoles")
    def test_steps_never_open_a_console_window(self) -> None:
        from nightloop.proc import run
        code = "import ctypes; print(ctypes.windll.kernel32.GetConsoleWindow())"
        result = run([sys.executable, "-c", code], cwd=Path.cwd(), timeout=30)
        self.assertEqual(result.out.strip(), "0")

    def test_timeout_kills_the_whole_process_tree(self) -> None:
        # The child starts a grandchild that holds the output pipe; a plain kill would block until it exits.
        code = ("import subprocess, sys, time; "
                "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); time.sleep(60)")
        started = __import__("time").monotonic()
        result = run([sys.executable, "-c", code], Path.cwd(), timeout=3)
        self.assertEqual(result.code, 124)
        self.assertLess(__import__("time").monotonic() - started, 25)
        self.assertIn("process tree killed", result.out)


class ConfigAndHelpers(LoopCase):
    def test_config_requires_gates(self) -> None:
        path = self.state_dir / "overnight.json"
        path.write_text(json.dumps({**json.loads(path.read_text(encoding="utf-8")), "gates": []}), encoding="utf-8")
        with self.assertRaises(ConfigError):
            load_config(self.state_dir)

    def test_protected_files_only_block_edits_and_deletes(self) -> None:
        cfg = load_config(self.state_dir)
        rows = [("M", "tests/test_calc.py"), ("A", "tests/test_new.py"), ("D", "web/a.test.ts"), ("M", "calc.py"),
                ("T", "pkg/foo_test.py")]
        self.assertEqual(protected_violations(cfg, rows), ["tests/test_calc.py", "web/a.test.ts", "pkg/foo_test.py"])

    def test_forbidden_files_block_any_change_including_creation(self) -> None:
        cfg = load_config(self.state_dir)
        rows = [("A", ".claude/settings.json"), ("A", "app/.claude/settings.local.json"), ("M", "app/package.json"),
                ("A", "CLAUDE.md"), ("A", ".github/workflows/x.yml"), ("M", "app/vitest.config.ts"), ("A", "src/ok.ts")]
        self.assertEqual(forbidden_violations(cfg, rows), [p for _, p in rows[:-1]])

    def test_changed_arg_is_relative_to_workdir_and_skips_deletes(self) -> None:
        cfg = load_config(self.state_dir)
        cfg.raw["workdir"] = "app"
        rows = [("M", "app/src/a.ts"), ("D", "app/b.ts"), ("M", "other/c.ts")]
        self.assertEqual(_changed_arg(cfg, rows), '"./src/a.ts"')
        with self.assertRaises(UnsafeFileName):
            _changed_arg(cfg, [("A", 'app/x$(touch pwned).ts')])

    def test_changed_gates_receive_the_files(self) -> None:
        seen = self.tmp / "seen.txt"
        gate = f'"{sys.executable}" -c "import sys; open(r\'{seen}\', \'w\').write(\' \'.join(sys.argv[1:]))" {{changed}}'
        path = self.state_dir / "overnight.json"
        path.write_text(json.dumps({**json.loads(path.read_text(encoding="utf-8")),
                                    "gates": [{"name": "t", "cmd": GATE}, {"name": "related", "cmd": gate}]}), encoding="utf-8")
        self.scene(plan=[plan_reply(), DONE_PLAN], direct=[{"write": {"calc.py": GOOD_CALC, "new_mod.py": "Y = 2\n"}}], review=[ACCEPT])
        self.night()
        self.assertEqual(sorted(seen.read_text(encoding="utf-8").split()), ["./calc.py", "./new_mod.py"])

    def test_stop_file_and_limits(self) -> None:
        cfg = load_config(self.state_dir)
        self.assertEqual(_stop_reason(cfg, 0, lambda: 0, 0, 0, 0), "")
        self.assertIn("hour", _stop_reason(cfg, 0, lambda: 3601, 0, 0, 0))
        self.assertIn("rounds", _stop_reason(cfg, 0, lambda: 0, 5, 0, 0))
        (self.state_dir / "STOP").write_text("x", encoding="utf-8")
        self.assertEqual(_stop_reason(cfg, 0, lambda: 0, 0, 0, 0), "stop requested")

    def test_plan_falls_back_to_direct_when_arena_is_off(self) -> None:
        cfg = load_config(self.state_dir)
        cfg.raw["arena"] = {**cfg.raw["arena"], "agents": 0}
        task = steps.parse_plan(cfg, plan_reply(mode="arena")["reply"])
        self.assertEqual(task.mode, "direct")

    def test_template_goals_stop_the_night_before_any_call(self) -> None:
        shutil.copyfile(loop.TEMPLATES / "GOALS.md", self.state_dir / "GOALS.md")
        self.scene(plan=[plan_reply()])
        self.assertIn("write your own goals", self.night())
        self.assertEqual(self.calls(), [])

    def test_only_placeholder_lines_count_as_template_goals(self) -> None:
        from nightloop import backlog
        self.assertTrue(backlog.is_example("- (example) Raise coverage"))
        self.assertFalse(backlog.is_example("- Touch docs/(example)/"))

    def test_template_backlog_example_is_not_a_task(self) -> None:
        self.assertEqual(backlog.items(loop.TEMPLATES / "BACKLOG.md", backlog.TODO), [])

    def test_a_reworded_backlog_item_is_still_moved_and_needs_human_is_never_picked(self) -> None:
        cfg = load_config(self.state_dir)
        self.assertEqual(steps.parse_plan(cfg, plan_reply(item="Add `add()`.")["reply"]).backlog_item, "Add add()")
        self.assertEqual(steps.parse_plan(cfg, plan_reply(item="Something else")["reply"]).backlog_item, "")
        backlog.move(cfg.backlog_path, "Add add()", backlog.NEEDS_HUMAN, "failed 2x")
        with self.assertRaisesRegex(ValueError, "needs a human"):
            steps.parse_plan(cfg, plan_reply()["reply"])

    def test_a_change_no_gate_looks_at_is_rejected(self) -> None:
        cfg = load_config(self.state_dir)
        cfg.raw["workdir"] = "sub/project"
        cfg.raw["gates"] = [{"name": "changed", "cmd": "echo {changed}"}]
        ok, reason, _ = run_gates(cfg, self.source, [("A", "elsewhere/file.py")])
        self.assertEqual((ok, reason), (False, "no gate checks these files: elsewhere/file.py"))
        self.assertTrue(run_gates(cfg, self.source, None)[0], "the baseline has no changed files to check")

    def test_code_the_detected_gates_cannot_see_is_rejected(self) -> None:
        path = self.state_dir / "overnight.json"
        config = json.loads(path.read_text(encoding="utf-8"))
        path.write_text(json.dumps({**config, "gates": [{"cmd": "npm run typecheck"}]}), encoding="utf-8")
        cfg = load_config(self.state_dir)
        self.assertEqual(cfg["gates"][0]["covers"], ["*.ts", "*.tsx"])
        cfg.raw["gates"][0]["cmd"] = "echo ok"
        self.assertTrue(run_gates(cfg, self.source, [("M", "a.ts"), ("M", "README.md")])[0])
        ok, reason, _ = run_gates(cfg, self.source, [("M", "a.ts"), ("M", "scripts/x.mjs")])
        self.assertEqual((ok, reason), (False, "no gate checks these files: scripts/x.mjs"))

    def test_a_call_gets_at_most_what_is_left_of_the_night(self) -> None:
        self.configure(limits={"max_cost_usd": 1.5})
        self.scene(plan=[plan_reply()], direct=[{"write": {"calc.py": GOOD_CALC}, "cost": 1.0}], review=[ACCEPT])
        self.night()
        argv = {c["kind"]: c["argv"] for c in self.calls()[:3]}
        self.assertEqual(argv["direct"][argv["direct"].index("--max-budget-usd") + 1], "1.40")
        self.assertEqual(argv["review"][argv["review"].index("--max-budget-usd") + 1], "0.40")

    def test_running_out_of_money_keeps_the_cost_and_does_not_blame_the_task(self) -> None:
        self.configure(limits={"max_cost_usd": 1.0})
        self.scene(plan=[plan_reply()], direct=[{"error": True, "reply": "budget", "cost": 0.9}])
        self.assertIn("budget", self.night())
        row = self.records()[0]
        self.assertEqual(row["stage"], "limit")
        self.assertAlmostEqual(row["cost_usd"], 1.0, places=5)
        self.assertEqual(backlog.items(self.state_dir / "BACKLOG.md", backlog.TODO), ["Add add()"])

    def test_the_lock_stays_fresh_while_the_loop_works(self) -> None:
        lock = self.state_dir / "lock"
        lock.write_text("{}", encoding="utf-8")
        os.utime(lock, (1, 1))
        with state.heartbeat(self.state_dir, every_s=0.05):
            time.sleep(0.5)
        self.assertGreater(lock.stat().st_mtime, time.time() - 30)

    def test_a_stop_asked_for_during_startup_is_kept_only_when_told_to(self) -> None:
        self.scene(plan=[DONE_PLAN])
        (self.state_dir / "STOP").write_text("x", encoding="utf-8")
        self.assertEqual(run_night(load_config(self.state_dir), night="n1", keep_stop=True), "stop requested")
        self.assertIn("backlog is empty", run_night(load_config(self.state_dir), night="n1"))

    def test_the_owners_dashes_stay_in_the_task(self) -> None:
        path = self.state_dir / "BACKLOG.md"
        backlog.add_todos(path, ["Add retry — only for GET"])
        self.assertIn("Add retry — only for GET", backlog.items(path, backlog.TODO))
        backlog.move(path, "Add retry — only for GET", backlog.NEEDS_HUMAN, "failed 2x, last: x — y")
        self.assertEqual(backlog.items(path, backlog.NEEDS_HUMAN), ["Add retry — only for GET"])
        self.assertEqual(backlog.items(path, backlog.TODO), ["Add add()"])

    def test_the_spend_cap_covers_every_run_of_the_night(self) -> None:
        self.configure(limits={"max_rounds": 1, "max_cost_usd": 1.0})
        self.scene(plan=[plan_reply()], direct=[{"write": {"calc.py": GOOD_CALC}, "cost": 2.0}], review=[ACCEPT])
        self.night()
        self.assertIn("budget", self.night())
        self.assertEqual(len(self.records()), 1)

    def test_a_timed_out_call_counts_its_whole_budget(self) -> None:
        cfg = load_config(self.state_dir)
        cfg.raw["claude"] = [sys.executable, "-c", "import time; time.sleep(60)"]
        cfg.raw["timeouts_s"] = {"plan": 1}
        cfg.raw["budgets_usd"] = {"plan": 0.75}
        result = call(cfg, "x", self.source, step="plan", tools=("Read",), log=self.tmp / "t.log")
        self.assertEqual((result.ok, result.cost_usd), (False, 0.75))

    def test_backlog_dedupes_followups(self) -> None:
        path = self.state_dir / "BACKLOG.md"
        self.assertEqual(backlog.add_todos(path, ["Add add()", "New thing", "new  thing"]), ["New thing"])
        backlog.move(path, "New thing", backlog.DONE, "r1")
        self.assertEqual(backlog.items(path, backlog.TODO), ["Add add()"])
        self.assertIn("- [x] New thing — r1", path.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
