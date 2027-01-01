# Overnight loop

Agents improve a repo while you sleep. Each round: a planner picks one task, builders do it in a
throwaway git worktree (one agent, or an `/arena` tournament), a script runs your gates, an
independent reviewer accepts or rejects, and accepted work is committed to `overnight/<date>` in a
dedicated clone. Nothing touches your working copy or `main`, and nothing is pushed.

```
plan (read-only) → build (direct | arena) → gate (script) → fix once → review → land
```

Needs Python 3.9+, git and the `claude` CLI. Arena mode also needs the arena skill in
`~/.claude/skills/arena`. Standard library only.

## Set up

```powershell
python overnight\loop.py init --source C:\path\to\your\repo --dest C:\code\agents-overnight --workdir Agent_Inspection
```

This clones your repo into a separate folder the loop owns and writes
`C:\code\agents-overnight\.overnight\` with:

| File | What it is |
|---|---|
| `GOALS.md` | **You write this**; the loop won't start while it still has the `(example)` lines. Every task must serve it; the reviewer rejects work that doesn't. |
| `BACKLOG.md` | Todo / Done / Needs human. You add tasks; the loop moves them and adds follow-ups. |
| `overnight.json` | Gates, limits, budgets. `init` detects gates from `package.json`. |

Then run one night by hand and read `REPORT.md`:

```powershell
python overnight\loop.py run --state C:\code\agents-overnight\.overnight
```

## Every night (Windows)

```powershell
overnight\schedule.ps1 -State C:\code\agents-overnight\.overnight -At 01:00
overnight\schedule.ps1 -State C:\code\agents-overnight\.overnight -Unregister   # remove it
```

The task wakes the PC (allow wake timers in Power Options), runs only while you're signed in,
never starts twice, runs at normal priority, and Windows stops it after `-MaxHours` (default 10).
The loop keeps the PC awake while it works. Output goes to `.overnight\scheduler.log`.

## In Waystation

Usage & schedules → **Overnight**: **Connect** the loop it finds (or give its
`.overnight` folder), write your goals and tasks there, then **Run now**, **Stop after this
round**, the rounds and the morning report. The API is `GET /api/overnight` and
`POST /api/overnight/{config,plan,run,stop}`. Remote devices need Full access for all of it.

## In the morning

`REPORT.md` lists every round and the commands to pull the branch into your checkout:

```
git fetch "C:\code\agents-overnight" overnight/2026-11-21:overnight/2026-11-21
git diff main...overnight/2026-11-21
```

Per-round prompts, logs, task files and diffs are in `.overnight\rounds\`.

## Safety rails

- **Gates are run by the script, not the agents.** A round lands only if every gate passes and every
  changed file was checked by one. A gate's optional `covers` lists the files it can see; the detected
  ones cover TypeScript. `unchecked_ok` lists what may land without a check (text and styling).
  `{changed}` in a gate command becomes the changed files, e.g.
  `npx vitest related --run --passWithNoTests {changed}`.
- **Baseline first.** If a gate already fails before any change, the night stops and says so.
- **Existing tests are read-only.** Modifying or deleting files matching `protected` rejects the
  round. New test files are fine.
- **Some files can't be touched at all.** Creating or changing anything in `forbidden` (`.claude/`,
  `.mcp.json`, `CLAUDE.md`, CI, `package.json`, test and TypeScript config, `node_modules`) rejects the
  round outright, with no fix attempt, so no agent ever runs with settings another agent wrote.
- **Tool allowlist per step.** The planner and reviewer can only read. Builders can edit and run the
  gate commands; the arena may run only its `bracket.py`. `git push/commit/reset/checkout/rebase`,
  `curl`, `npm install`, web access, `.env` files anywhere, and edits under `node_modules` or `.claude`
  are always denied. Every call loads only your user settings, never the worktree's.
- **Interactive hooks are off for agents.** Your user settings bring your hooks with them, and ECC's
  GateGuard denies each session's first shell command until someone answers it, so agent calls run
  with `ECC_GATEGUARD=off`. Your own sessions keep it. Set `"env": {"ECC_GATEGUARD": "on"}` to undo.
- **No secrets, no push.** Agents and gates get an allowlisted environment (PATH, home folders,
  `ANTHROPIC_*`/`CLAUDE_*`, plus `env` from the config). `init` disables pushing from the clone.
- **Hung commands die.** A timeout kills the whole process tree, so a stuck test can't stall the night.
- **Not a sandbox.** Gates run code the agents wrote, with your user account. The rails above stop
  accidents and obvious bypasses; review the branch before you merge it.
- **Spend limits.** `budgets_usd` caps every call (`--max-budget-usd`), `limits.max_cost_usd` caps the
  night, across every run that night. Each call gets at most what is left. Hitting your account's usage limit ends the night without blaming the task.
- **Stops.** Max rounds, max hours, max cost, N rejections in a row, an empty backlog, or a `STOP`
  file (`loop.py stop`, or the Waystation button). A task that fails twice moves to *Needs human*.

## overnight.json

| Key | Default | Meaning |
|---|---|---|
| `repo` | (set by init) | The loop's own clone. |
| `workdir` | `.` | Project folder inside the repo; gates run here. |
| `base_ref`, `fetch` | `origin/main`, `true` | The night branch starts from (and rebases onto) this. |
| `gates` | detected | `[{"name", "cmd"}]`, run in order; at least one required. |
| `arena` | `{"agents": 8, "mode": "auto"}` | `mode`: `auto` (planner decides), `always`, `never`. |
| `limits` | 6 rounds, 6 h, $30, 3 rejections, 1 fix attempt | Night-level stop rules. |
| `budgets_usd`, `timeouts_s` | per step | Per-call caps for plan, direct, arena, apply, fix, review. |
| `protected` | tests, test config | fnmatch patterns that may not be modified or deleted. |
| `link_dirs` | `node_modules` from your repo | Linked into each worktree so gates can run without installing. |
| `model`, `env`, `claude` | CLI defaults | Model, extra environment, and the CLI command. |

## Tests

```
python -m unittest discover -s overnight/tests       # the loop, end to end, with a scripted fake claude
npx vitest run tests/overnightLoop.integration.test.ts   # the daemon API driving the real loop
```
