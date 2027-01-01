# Waystation

**See and steer every coding agent on your machine (Claude Code, Codex and more) from one place.**

![Waystation: live agents as a crew in the station scene, with the workspace sidebar](docs/waystation.png)

## Why Waystation

**Coming soon:** Software factory and Architecture are unavailable in public builds. Their tabs show a blurred label and “Coming soon.” The Architecture and agent-platform capabilities described below are development previews.

Construct [multipurpose agents in the Architecture workspace](docs/architecture-workspace.md), with [executable resources and an activity dashboard](docs/agent-resources.md). Configure SQLite/PostgreSQL memory, build JavaScript or HTTP tools, and deliver outputs to files or webhooks. Choose a restrained coding runtime or an OpenAI, Anthropic, or compatible API brain, keeping keys separate from the graph. Run agents and manage history, logs, approvals, cancellations, and retries across architectures. Designs save locally, with undo for manual and architect edits.

The [agent platform](docs/agent-platform.md) adds immutable local deployments, persistent agent conversations, reusable versioned skills/tools/memory, Tavily search, service connections, environment limits, a durable run queue, schedules and scoped webhook triggers. Inspect each deployed agent's architecture and download its traces and output artifacts. Draft edits stay separate from deployed versions. [Central secrets and agent quality tools](docs/agent-evaluation.md) add reusable credential references, local JavaScript/Docker sandboxes, versioned datasets, deterministic/code/LLM evaluators, experiments and result comparison.

The [hosted Architecture workspace](docs/hosted-agent-platform.md) adds a container deployment with OIDC login, organization roles, separate organization workers and encrypted credentials. Connected agents execute as workflows with checkpoints, approvals, execution limits and guarded production promotion. This is a single-host deployment foundation; the runbook covers the identity, restore, load and security checks required before serving customers.

Agents can now [control Waystation through its built-in MCP](docs/waystation-mcp.md): create notes and tiles, open files and local previews, inspect their workspace, and show results in the canvas. New Waystation-managed sessions receive the tools automatically; `npm run mcp:configure -- --apply` connects external coding agents.

[Review what agents changed](docs/code-review.md): per-turn diffs, risk flags, line comments sent back to the agent, approve or revert, a commit gate and second-opinion reviewers. Connect an Obsidian vault or Notion for context, review records and task sync.

[Research with a coding agent](docs/research.md): collect papers, pages and files, ask questions answered with page citations you can click, and keep notes alongside, in an Obsidian vault if you like. It uses your existing Claude or Copilot sign-in instead of an API key.

[Foundry](docs/foundry.md) turns approved tickets into checked branches or pull requests: agents build them in isolated containers, and the **Foundry** tab shows where each one is. It is an early version.

Create and select [Git worktrees on the canvas](docs/git-worktrees.md), then launch Claude Code, Codex, or console tiles in them. Use a **Worktree** tile to keep a branch workspace manager on your board, or enable **Use a Git worktree** while creating a terminal tile.

- **One view across vendors.** Native integrations, configured ACP agents and recognized CLI runtimes appear together. Process observations are labeled separately from managed conversations.
- **Intercept and approve tool calls.** Hold an agent's next tool call, then approve it, edit its input, or deny it with an instruction. You can also send messages, stop agents, delegate their work and attach skills.
- **Mixed provider teams.** Choose Claude, Codex, Copilot or connected ACP agents. Members share a task board and message each other, work in separate git worktrees, and merge when you're ready.
- **Runaway guard and cost estimates.** Each card shows its model, an estimated cost and how full its context is. The guard steps in when an agent loops, keeps failing or goes over a spend limit.
- **The animated station.** Live sessions appear as a small illustrated crew, with an office for each project folder, so you can tell at a glance who is working, who is waiting and who needs you.

Runs locally on Windows. Node 22.20+.

## Quick start

Launch the desktop application from this folder:

```powershell
npm ci
npm run desktop
```

On first launch, **Desktop setup** checks your tools and explains how to connect your own agent accounts. Missing optional tools do not block the station. Closing the window keeps Waystation in the tray; choose **Quit Waystation** to stop it. See the [desktop guide](docs/desktop.md) for configuration, updates, and troubleshooting.

For the browser interface:

```bash
npm ci
npm start          # builds the UI if needed, starts Waystation, and opens it in your browser
```

That's it: the browser opens straight into your workspace. Press Ctrl+C in the terminal to stop Waystation. If Waystation is already running, `npm start` just opens the browser.

- `npm start -- --no-open` starts Waystation without opening a browser. Run `npm run open` later to open it.
- After `npm link` (or a global install from this folder), the same launcher is available as the `waystation` command.
- `npm run serve` is the old two-step start: it builds the UI and runs the daemon in the foreground, printing a link like `http://127.0.0.1:4317/#token=…`. Open that link, or run `npm run open`, then click **Enter the station**.

The access token changes every time Waystation starts. The launcher never prints it.

To have Waystation intercept and instruct the Claude Code sessions you already run, click **Install hooks** in the top bar (see [Hooks](#hooks)).

To send to an **idle Claude session in its original VS Code terminal**, run `npm run vscode:install`, restart Waystation, and run **Waystation: Connect terminal sessions** from VS Code's Command Palette. The local companion keeps the existing Claude process and conversation. Keep the terminal input empty when sending. See the [terminal bridge guide](integrations/vscode/README.md) for setup and limits.

## Waystation: your animated agent workspace

Open the station to see live sessions as a crew of original vector characters: Pip, Mica, Orbit, Sprout, Bolt, and Nova. Character identities stay consistent for each session. Working characters type, waiting characters wave for attention, idle characters stroll, and stopped characters sleep. The scene is a visualization; character movement does not issue agent commands.

Each working folder has its own office. To start somewhere new without another editor, choose **Workspaces → Open folder…** (or **New folder…** to create one), then **Launch an agent here** or **Start a team here**. **Close project** (or the tab's ×) closes the workspace and stops everything in it: agents, consoles, app previews and teams (disbanded, with their branches and worktrees kept). Waystation lists what will stop and asks first. Nothing on disk changes. Sessions Waystation cannot stop, such as a runtime owned by an editor, keep running and are named in that dialog. Switch between **folder tabs** above the floor to see only that folder's agents and crew; the selected folder's full path appears below the tabs. Folders with the same name are distinguished by their parent paths. Team members share a table in their team's repository office, including members working in separate worktrees. Sessions without a known folder appear in **Unassigned**.

Agents launched through Waystation keep their name and controls when the background scanner discovers their session transcript. The managed session and its transcript observation share one dashboard entry. Genuine subagents and independent sessions remain separate.

Choose **Moonbase**, **Greenhouse**, or **Deep Sea** to change the environment. Your theme preference is saved in your browser. Use the office crew selector to view a team within the selected office, the deck arrows to see larger crews, and the camera button to zoom or fit the floor. Click a character or a crew row to open the existing agent controls. Folder tabs also work in the full-screen station; use the arrow keys to switch tabs.

Tool calls waiting for your approval and runaway-guard alarms also appear in the station scene, so you can act on them right there. When you come back after a while, the overview opens with a **While you were away** recap of what finished, what failed and who is waiting for you.

**Explore the demo** shows a clearly labeled sample crew without launching agents or enabling live actions. The pause button stops scene animations, and the scene also follows your system's reduced-motion setting.

Spawned Claude Code and Codex subagents are linked to their parent sessions. Dashed arrows on the floor connect parents to their subagents, and parent desks show a subagent count. Selecting a parent or child highlights the link. The crew list groups helpers beneath their parent and labels who spawned them. Open a session's Overview to navigate to its parent or any of its spawned subagents, including helpers beyond the floor's three-character preview. The agent cards preserve multiple generations of nesting.

Select a session to open **Overview**, **Activity**, or **Details**. Overview shows its current state and available actions. Activity starts with conversation messages; use **Tool calls** or **Everything** to inspect recorded tools and session updates. Tool payloads and technical session identifiers are expandable, and recorded activity is searchable. Observed sessions explain where to send messages rather than showing unavailable controls.

The interface is dark by default (with a light theme toggle in the top bar) and uses locally hosted [Geist Sans and Geist Mono](https://github.com/vercel/geist-font). Their OFL license is included in `web/public/fonts/Geist-LICENSE.txt`.

## What you can do with each agent

Every card carries a badge saying how much control the tower has:

| Badge | Which agents | See live | Intercept / instruct | Stop | Delegate / skills |
|---|---|---|---|---|---|
| **Full control** | Agents launched from **+ New agent** (Claude Agent SDK, or `codex exec`) | ✅ | Claude: approve, deny or edit each tool call, send messages, interrupt. Codex: send follow-ups between turns. | ✅ | ✅ |
| **Hook control** | Your existing Claude Code sessions (terminal or VS Code) | ✅ | ✅ once hooks are installed | ✅ (stops the `claude.exe` process and its children) | ✅ |
| **Observe only** | Codex threads in your editor, Aider, Gemini CLI, Cursor Agent, OpenCode, Goose | ✅ | ❌ | Standalone CLIs only | Delegate hands off to a new Claude agent |

How the actions work:

- **Intercept:** the agent's next tool call is held until you choose **Approve**, **Edit input**, **Deny + instruct**, or **Let agent ask** (which falls back to Claude Code's own permission prompt).
- **Instruct:**
  - Managed agents start a message immediately when idle, or queue it for the next turn while working. The queue below the composer shows pending instructions, edits, cancellation, and delivery history. Pending messages survive restarts. Interrupt, Stop, a failed turn, and uncertain submissions put messages on hold for your review; they are never resent automatically.
  - Hooked Claude Code sessions receive it after their next tool call, or when they try to stop.
  - Idle Claude sessions connected through the VS Code companion receive messages in their original terminal immediately. Other idle hooked sessions receive the instruction with the next prompt typed there.
- **Delegate:**
  - From a Claude session, starts a managed agent that forks the session's full context and works on a new task.
  - From any other agent, starts a managed agent with a summary of that agent's recent activity.
  - Optionally stops the original agent.
- **Skills:** copies a skill from `~/.claude/skills` or an installed plugin into the project's `.claude/skills`, then tells the agent about it (when it accepts instructions).

Editor-hosted Codex threads can't be stopped from the tower. They share one app-server process with your editor, and stopping it would end every Codex thread there.

## Session history, recovery, and completion review

**Session history** in the sidebar keeps conversations after they leave the live fleet. Search requests and replies, filter by project or status, and open the recorded conversation, activity, and file diffs. History starts with sessions Waystation sees after this update; it does not import every old transcript on your machine. Recorded history is retained locally in `tower.db` beyond the normal seven-day activity cleanup; the page shows the 100 most recent sessions.

**Which agents get a skill or context doc** is set on the item in **Library**: *Only when I pick it* (the default), *All agents*, or *Agents in specific projects* (those folders and everything below them). Items that apply are already ticked in New agent, New team, Add member and new schedules, and you can untick them there; delegated agents get them directly. Saved schedules and running agents keep the selection they started with. Factory, Foundry, Research and Architecture agents do not use these settings. Plugin skills follow their plugin: duplicate one to choose who gets it. Context that belongs to one repository is usually better in its own `CLAUDE.md` or `AGENTS.md`.

**Resume conversation** restores a closed Claude or Codex conversation with its original session id, name, model, role instructions, and saved library loadout. It waits idle for your next instruction. A conversation still open elsewhere cannot be resumed concurrently; team members are resumed through their team. Missing folders or missing conversation ids produce an explanation. Generated integration credentials are recreated, rather than saved in session history.

**Message queue** keeps exact message text in the local database. You can edit or cancel instructions that have not been submitted. Claude hook tickets are changed atomically so an instruction already claimed by a hook cannot be rewritten. After a restart or uncertain delivery, check the conversation and choose **Review delivery** before resending a saved message. Delivered means accepted by the runner or acknowledged by the terminal/hook, not that the task is finished.

**Review** in an agent's details shows the original request, latest result, recorded checks, file changes, and diffs. Check outcomes come from tool results; unsupported or missing outcomes stay unknown. Save acceptance notes and unresolved issues, or mark a successful turn verified after reviewing the applicable evidence. Verification records your acceptance; it does not execute tests. Changes to the conversation or reviewed file contents invalidate the old verification. The current folder diff includes changes by other agents and by you, and is not a historical snapshot of the agent's edits.

## Cost, guard rails, templates and schedules

**On every agent card:**
- the model it runs;
- an estimated cost;
- how full its context window is.

A red strip appears when an agent's last turn failed, or when the runaway guard stepped in.

**Spend.** Costs are estimates at Anthropic list price, from the token counts in each session's transcript.
- Codex agents show tokens only. There is no list price we can rely on for them.
- If you use a subscription plan, you are billed differently.
- **Usage & schedules** in the sidebar shows today, the last 7 days, and the agents that spent the most.

**Runaway guard.** It watches every agent for:
- the same tool call repeated 6 times in a row;
- 6 errors within 3 minutes;
- optionally, spending past a per-agent limit.

It steps in one level at a time:
1. It sends the agent a message telling it to stop and rethink.
2. Next time, it turns on tool approvals (Claude), or interrupts the turn (Codex).
3. It only stops an agent if you allow it to.

**Clear guard** in the agent's details resets it. Configure the guard with environment variables before `npm start`:
- `AGENT_TOWER_AGENT_BUDGET_USD=5`: per-agent spend limit.
- `AGENT_TOWER_BREAKER_HARD_STOP=1`: allow the last level, stopping the agent.

**Daily spend cap** (**Usage & schedules → Usage**). Set a cap for all agents together and per project folder, per local day (list-price estimates).
- Over a cap, scheduled runs and software-factory stages wait instead of launching, and running agents launched here are moved to approval-per-tool-call through the runaway guard (once per agent per day; **Clear guard** lets one carry on). Agents you launch yourself are never blocked.
- Optionally hold schedules and factory stages while a vendor's plan window (Usage windows) is at 80, 90 or 95% or more. A waiting factory stage starts by itself when the cap or window allows; a schedule keeps retrying until its normal 10-minute catch-up window ends.
- A banner at the top of the workspace appears when a cap is nearly used (80%) or exceeded.

**Agents editing the same file.** When two agents in the same checkout (not separate worktrees, and not a parent with its own subagent) write the same file within 10 minutes, both cards show **Shared file** and a panel lists the file. **Tell them** messages each agent that can receive messages; **Move … to a worktree** creates a `waystation/<name>-<id>` branch worktree from the last commit, starts a new agent there with a summary of the original's recent work, and stops the original. Uncommitted edits stay in the shared checkout.

**Keyboard.** `Ctrl K` opens a command palette for agents, teams, views and actions. `N` / `Shift N` step through everything that needs you (held tool calls and questions first, then guard alarms, waiting agents and shared files). On a focused tool call: `A` approves, `E` edits the input, `D` denies with an instruction, `Ctrl Enter` sends, `Esc` cancels. On a question: `1`–`9` pick an option, `Enter` sends. Shortcuts never fire while you type in a field, a terminal or the code editor.

**Rename** any agent from its details. The name is kept across tower restarts.

**Restart & continue** (agents launched here):
- It stops the agent and starts it again on the same conversation, optionally on a different model.
- It is not available for team members (pause and resume the team instead) or for agents open in your terminal.

**Questions.** When a managed Claude agent asks you something (Claude Code's `AskUserQuestion`), the question appears with the approvals. Pick an option or type an answer.

**Templates.** In **New agent**, **Save as template** keeps the agent type, model, name, role instructions and first task. Picking a template later only fills in the form; you still press Launch.

**Schedules** launch an agent at a set time on chosen weekdays (**Usage & schedules → New schedule**).
- A run missed by more than 10 minutes, because the tower was off or the PC asleep, is skipped rather than fired late.
- **Run now** launches one immediately.

**Prerequisites.** That page also checks Node, Git, Claude Code, Codex, Windows Terminal and the hooks. It only reports; it never installs anything.

## Working in the real Claude Code or Codex CLI

Every Claude Code and Codex session can be opened in the real CLI, in a Windows Terminal tab, so you use it exactly like your own session, with `/usage`, `/model`, `/compact` and the rest.

- **Open in Claude Code / Codex** (agent details, for sessions running outside Waystation, such as your own Claude Code sessions or Codex threads in your editor): opens a copy of the conversation (`claude --resume <id> --fork-session`, or `codex fork <id>`) in the session's folder. The original keeps running where it is; from then on the two are separate. A Claude session with no conversation yet opens as a new session in its folder.
- **Agents launched from Waystation are only ever ended from Waystation.** While one is open in your terminal it keeps its card (marked *In your terminal*). Closing the terminal hands it back: Waystation resumes the same conversation and the agent waits, idle, for instructions. **Stop** in Waystation closes its terminal session and ends it. With hooks installed, messages sent from Waystation reach the terminal session after its next tool call.
- **Continue in Claude Code / Codex** (agent details, for agents launched from Waystation): once the agent is idle, Waystation stops its own copy and opens a Windows Terminal tab running `claude --resume <session>` (or `codex resume <thread>`) in the agent's folder, with the same conversation and model. With hooks installed, Waystation keeps showing it as a Hook-control session.
- **CLI** (team page, per member): the same, for a team member. Its session keeps its `team` tools (channel, board) and its standing instructions, plus a note that you are now driving it.
  - While it is open in your terminal, the team never wakes it or starts a second copy. Messages to it wait.
  - When you exit the CLI or close the tab, the member rejoins the team straight away on that same session (idle, without spending budget, unless mail is waiting). **Take back** does this immediately; the old tab then loses team access.
  - A member in your CLI uses your normal Claude Code permission prompts instead of the team's file guard rail, so check what it writes.
- **Open in Claude Code** (team page header): a Claude Code session for you, as the operator, opened in the project. It has team tools for you (`team_status`, `read_channel`, `send_message`, `pause_team`, `resume_team`, `member_changes`) but cannot merge or disband: those stay in Waystation. Messages it sends are posted as the operator, and Claude Code asks your permission for each tool call. Its access ends when the session closes.

How it works: the tab runs a small launcher (`daemon/cli/launchCli.ts`). The tower writes a one-time ticket into its private folder (`%LOCALAPPDATA%\agent-tower\cli-tickets`) with the command and folder; the launcher reads and deletes it, checks in with the tower, and only then starts the CLI. If the tower doesn't confirm the session, the CLI is not started, so a session can never run in your terminal and in the team at once.
- Tokens never appear on a command line. Claude Code reads its team token from a private MCP config file next to the ticket (passed with `--mcp-config <file>`); Codex receives it in its environment. Both files are deleted when the session ends.
- The tower watches both the launcher and the CLI process. The session ends when you exit the CLI or close the tab, not if only the launcher dies.
- Set `AGENT_TOWER_CLAUDE_EXE` if `claude.exe` is not in the npm global folder or on `PATH`.

Limits:
- A member that was in your CLI when the tower restarted rejoins the team when you resume it; close its old tab first. Its team access ended with the restart.
- **Take back** asks you to close the member's tab first: if that session keeps running, two copies of the member would work on the same conversation.
- A member open in your CLI can't be merged until it is back with the team.
- The first time Claude Code runs in a folder from a terminal, it asks whether you trust that folder. That prompt is Claude Code's own.

## Text console (optional)

A lightweight, text-only console can follow an agent or team from any terminal without opening the CLI. It is not Claude Code: slash commands such as `/usage` don't exist there. Start it from this folder:

```bash
npm run attach                          # list what you can attach to
npm run attach -- agent <id or name>    # one agent
npm run attach -- team <id or name>     # one team (add --all to include member tool activity)
```

The console shows recent history, then streams live activity. It is a view onto the tower, not a second copy of the agent: closing it (`/quit` or Ctrl+C) leaves everything running.

- **Agent console:** type a message to send it. `/interrupt`, `/stop`, `/intercept on|off`, and `/approve`, `/deny [reason]` or `/ask` for a held tool call.
- **Team console:** plain text goes to everyone, `@name …` to one member. `/tasks`, `/members`, `/pause`, `/resume`, `/diff <member> [full]`, `/merge <member>`, `/attach <member>` (opens that member's own console), and `/filter channel|everything`.

`/help` lists the commands. Stopping and merging ask for confirmation, as they do in the UI. The console reads the access token from `daemon.json`, the same way `npm run open` does, so the token never appears on a command line. If Windows Terminal can't be started, the error shows the `npm run attach` command to run instead.

## Agent teams

On the **Console board**, click **Teams** and then **New team** to put several agents on one goal. On the canvas, each team appears as a frame around its members; **Open team** shows its task board, conversation and outputs. (The board's **Channels** button is different: it lets any running sessions message each other.) Teams can mix models: for example a Claude lead, a Codex builder and a Claude reviewer on Haiku. Each member can have its own model.

How a team works:

- **Sandboxes.** Each member gets its own git worktree and branch (`team/<name>-<id>/<member>`), stored in `%LOCALAPPDATA%\agent-tower\teams`, so members never overwrite each other or your checkout.
  - Codex members run with the `workspace-write` sandbox.
  - Claude members cannot use Write/Edit outside their worktree, or on agent and git configuration inside it. Shell commands aren't covered, so treat this as a guard rail, not a security boundary.
- **Shared channel and task board.** Every member, whatever its model, gets the same `team` MCP tools: `team_roster`, `post_message`, `read_messages`, `list_tasks`, `create_task`, `claim_task`, `update_task`, `handoff`, and `finish_team` (lead only).
  - The tools are served by a small stdio bridge (`daemon/teams/team-mcp.mjs`) that both Claude and Codex launch.
  - Each member has its own token, so an agent can only act as itself, and it never sees the operator token.
- **Lead and workers.**
  - The lead receives the goal, splits it into tasks and assigns them.
  - Workers start only when they get their first task or message.
  - Finishing or blocking a task notifies the lead.
  - The lead calls `finish_team` once every task is done.
- **Wake-ups.** When a member has unread messages and is idle, the tower starts its next turn with those messages. This is how a Codex agent and a Claude agent hold a conversation.
- **Guard rails.**
  - Each team has a wake-up budget (one wake-up = one agent turn) and a time limit.
  - If everyone goes idle with work left, the lead is prompted once. If nothing changes after that, the team pauses.
  - A paused team never loops. **Resume** adds budget and time.
  - Intercept still works on Claude members.
- **Deliverables.** The **Outputs** tab collects the completion summary, clickable file cards, and branch diffs. Preview Markdown, text, CSV/TSV tables and images in the app; open supported files in a new tab, download them, or open their containing folder. Members publish files with `register_output` (title, description, path inside their own worktree; up to 20 MB each). Saved copies survive worktree cleanup and tower restarts. Older runs need their files published by a member before cards appear.
- **Shared log.** The team page shows the channel, task changes, merges and (under **Everything**) each member's tool activity. Agents see the channel and the board, not each other's raw transcripts.
- **You merge.** **Diff** shows a member's changes since the team started. **Merge** commits the worktree and merges its branch into the base branch, but only if your checkout is on that branch with no uncommitted changes. On a conflict, nothing is changed.
- **Disband** stops all members and removes their worktrees. Unmerged branches are kept.

The project folder must be the top of its own git repository; a subfolder of a larger repo is refused. If the folder isn't a repo yet, tick **Set up git**. Worktrees contain only committed files.

Teams survive a tower restart. They come back as **Stopped**, and **Resume** relaunches their members.

## Software factory (coming soon)

Open **Software factory** to configure a project’s reusable planner, builder and reviewer, required checks, approval points and repair limits. Its six sections are **Overview**, **Work**, **Agents**, **Workflows**, **Quality**, and **Settings**. Queue scoped requests with acceptance criteria, approve plans, inspect real branch diffs and check evidence, then accept and explicitly merge a candidate. Active work recovers paused after a restart. Factory decisions also appear in **Needs attention**.

See the [software factory guide](docs/software-factory.md) for setup, lifecycle behavior, first-version limits, and verification commands.

## Hooks

**Install hooks** adds one small script (`claude-hook.mjs`, copied to `%LOCALAPPDATA%\agent-tower\hooks`) to `~/.claude/settings.json`. It is registered for these events:

- `PreToolUse`
- `PostToolUse`
- `UserPromptSubmit`
- `Stop`
- `SessionStart`
- `SessionEnd`

Your settings are backed up to `%LOCALAPPDATA%\agent-tower\backups` first. **Remove hooks** deletes only the tower's entries.

Sessions started after you install pick up the hooks. Sessions that were already running may need a restart.

Safety rules:
- **Intercept off:** the hook never blocks anything. If the tower isn't running, Claude Code behaves exactly as before.
- **Intercept on:** if no decision arrives in time, or the tower is unreachable or returns an error, the hook answers **ask**, so Claude Code shows its normal permission prompt. A held call is never silently allowed.
- Stopping the tower normally turns off every Intercept. Intercept flags and queued instructions for a session are also cleared when that session ends.

## Security model

- The daemon listens on `127.0.0.1` only.
- The API and WebSocket require the per-run token, which is stored in your user-only `%LOCALAPPDATA%\agent-tower\daemon.json`.
  - The UI receives it in the URL fragment, which never reaches the server or its logs.
  - The WebSocket carries it as a subprotocol, not in a query string.
- `Host` and `Origin` are checked on every request, which blocks DNS rebinding and cross-site requests. The UI is served with a strict CSP and `frame-ancestors 'none'`.
- These actions require explicit confirmation and are written to an audit log (`GET /api/audit`):
  - stopping an agent
  - attaching a skill
  - installing hooks
  - instructions and approval decisions
- Stop only targets processes the tower discovered. Before stopping, it re-checks the process name and start time (to guard against a reused PID), and it never targets VS Code, terminals or shells.
- Event history is clipped, scrubbed of common secret formats, and kept for 7 days.

## Remote access (optional)

Reach your station from a phone or another computer on your private network. It is off until you turn it on in **Usage & schedules → Setup checks → Remote access**.

1. Click **Turn on remote access**, then **Sign in to Tailscale** and approve in your browser. Waystation joins your [Tailscale](https://tailscale.com) network as its own device (`waystation-<computer name>`): nothing else to install or run on this PC.
2. Install the Tailscale app on your phone and sign in with the same account.
3. Scan the QR code Waystation shows (or open the address, for example `https://waystation-my-pc.tail1234.ts.net`).
4. Choose what the device may do and click **Show a pairing code**, then enter the code on the phone. It is valid once, for 5 minutes. Each browser (and a Home Screen icon, which has its own storage) pairs once.

Prefer your own setup? Under **Advanced**, switch built-in Tailscale off and publish the gateway yourself, for example with `tailscale serve --bg 4318`, then enter the machine's Tailscale name. Developers build the built-in helper (`tsnet/`, Go 1.25+) with `npm run tsnet:build`; the installer build does it automatically.

What each device may do:

| Access | Allows |
|---|---|
| **View only** | The live station, agent activity and transcripts (including anything an agent printed), usage, schedules and history. |
| **Triage** (default) | Also review diffs, approve, edit or deny tool calls, answer questions, message, interrupt and stop agents, pause and resume teams, approve team plans. Approving and messaging can make an agent run commands, so a Triage device can run code through your agents: protect it like a key. |
| **Full control** | Everything, including terminals, files, browser tiles and launching agents. Only for devices you fully trust. |

How it is protected:
- The gateway listens on `127.0.0.1` only; Waystation never opens a port to your network or the internet. Built-in Tailscale (or Tailscale Serve, or another tunnel you set up) publishes it, with HTTPS, to devices on your own tailnet. Its sign-in is kept in `%LOCALAPPDATA%\agent-tower\tailnet`; **Sign out of Tailscale** removes this station from your tailnet.
- Each device holds its own random token in an HttpOnly, SameSite=Strict cookie (Secure over HTTPS). Waystation stores only its SHA-256. Devices never see the local access token: the gateway adds it when it forwards an allowed request.
- Anything not explicitly allowed for a level needs Full control. Remote-access settings, pairing, hook installation, agent bridges and the audit log are never reachable remotely.
- Removing a device, or changing what it may do, closes its live connections at once. A device unused for 30 days must pair again. Every remote change is recorded in the audit log with the device name.
- Remote connections to the live feed are receive-only: a device can never act as the desktop notification sink or a VS Code terminal bridge.
- Over HTTPS the device cookie is a `__Host-` cookie, so other services published under the same Tailscale name never receive it.
- Pairing needs a code shown on the desktop, so an agent cannot pair a device through the gateway. An agent that already holds the local access token (see Known limits) could start a pairing through the local API; check **Paired devices** if something looks wrong.
- The 5 wrong-code limit applies to the one active code, so another device on your tailnet could keep invalidating codes (an annoyance, not a way in). Start a new code if pairing keeps failing.

## Where things live

```
daemon/
  collectors/   Claude session registry + transcripts, Codex rollouts, process scan
  hooks/        claude-hook.mjs (runs inside Claude Code), installer, intercept/inbox flags
  managed/      Claude Agent SDK runner, codex exec runner, write guard
  teams/        team manager, board + MCP tools, git worktree sandboxes, stdio MCP bridge
  actions/      stop (taskkill guard), skills
  usage/        token and cost accounting (list prices, transcript parsing)
  guard/        runaway guard policy (loops, error storms, budget)
  ops/          rename, restart & continue, templates, schedules, prerequisites
  api/          HTTP + WebSocket server, request security
  tower.ts      service layer: every action goes through here and is audited
web/src/        React + Framer Motion UI
tests/          Vitest unit and integration tests (real hook script against a real server)
```

Runtime state (database, token, flags, backups) lives in `%LOCALAPPDATA%\agent-tower`, outside OneDrive. Set `AGENT_TOWER_HOME`, `CLAUDE_HOME` or `CODEX_HOME` to point elsewhere.

The desktop adds `desktop.json` for preferences and `desktop-profile` for its browser profile in that same data directory. Each user supplies their own accounts and integration secrets. A project license has not been selected yet.

Before publishing, use the [publication guide](docs/publication.md). `npm run export:source` prepares a clean source tree without old local captures or Git history.

## Development

To enable the unreleased Software factory and Architecture workspaces in a development checkout, create `web/.env.local` with `VITE_ENABLE_UNRELEASED_WORKSPACES=true`, then restart Vite or rebuild. The file is ignored by Git. Leave this variable unset for public builds; it controls UI availability, not API authorization.

```bash
npm run daemon:dev   # daemon that also trusts the Vite dev server origin
npm run dev:web      # Vite on http://127.0.0.1:5173 (proxies /api and /ws)
npm run open         # opens the dev UI when the daemon runs with --dev
npm test             # 273 tests
npm run test:coverage
npm run typecheck
```

## Known limits

- Managed Claude agents load your user settings, so your plugins, MCP servers and global hooks apply to them as they do to Claude Code. This keeps their behaviour familiar, but makes each turn slower and more expensive.
- **Team sandboxes stop accidents, not a hostile agent.** Members run as your Windows user. A member with a shell could read `%LOCALAPPDATA%\agent-tower\daemon.json`, which holds the tower's access token, and use it to approve its own tool calls or merge branches.
  - Claude members' file tools (Read/Grep/Glob) are blocked from that folder. Shell commands are not.
  - Real isolation needs a separate OS user or a container. That's the planned next phase. Until then, treat Intercept on a team member as a convenience, not a security boundary.
- What the tower does against a misbehaving member:
  - Member tokens are kept out of command lines.
  - Teammates' messages are quoted, so a teammate can't impersonate the operator.
  - Planted git hooks and fsmonitor settings are ignored when the tower runs git.
  - Branches that change `.claude/`, `.codex/`, `.mcp.json`, git hooks or attributes, or `CLAUDE.md`/`AGENTS.md` are never merged automatically.
- Team members load your user settings too, including global hooks. A hook that blocks tool calls slows every member down.
- A member can't be merged while it's mid-turn. Pause the team, or wait for that member to go idle.
- Team members can't run each other's code together until you merge, because each works in a separate folder.
- Codex members can't commit inside their sandbox. The tower commits their worktree when you merge.
- Codex threads are matched to running Codex processes heuristically and shown as "likely live" for up to an hour after their last write.
- Detection of other CLIs (Aider, Gemini CLI and so on) is by process name and command line, so it isn't exhaustive.


## Automatic agent discovery

Waystation checks running Windows processes every four seconds. Dedicated Claude and Codex collectors still supply their richer session data. A shared discovery catalog recognizes Copilot (including its VS Code runtime), Aider, Gemini CLI, Cursor Agent, OpenCode, Goose, Amp, Qwen Code, Auggie, Crush, Cline CLI, Kilo Code CLI and Kiro CLI. Detection depends on the process executable or Node/Python entry-script path; installation alone does not create a live card.

For an unfamiliar tool, open **Usage & schedules ? Setup checks ? Agent discovery**. Save its name and executable (for example `my-agent.exe`), or its entry-script package (for example `@example/coding-agent`). Rules are saved locally and apply without a restart. They identify running processes; they never launch the executable. Remove a custom rule to stop recognizing it without stopping its process.

Detected providers retain their names in provider filters, cards, the station, details and session history. The usage view names runtimes whose model/token/cost data is unavailable without counting them as zero usage. Process identity includes creation time, so a reused PID creates a separate history record. Process command lines are used only in memory and are not returned by discovery or saved in history.

Basic discovery observes a runtime, not individual conversations. It does not expose messages, tool activity, working folders, approval requests, model usage or conversation recovery. Editor runtimes may serve multiple conversations and cannot be stopped from Waystation. Standalone detected processes can be stopped only after verifying their creation time and executable identity. Managed launches, team tasks, templates and schedules use the shared provider catalog, including Claude, Codex and GitHub Copilot. Other tools need a provider adapter to gain managed capabilities. Providers hidden entirely inside an editor host, remote/WSL sessions, unusual runtime flags and unrecognized entry scripts need an additional discovery rule or dedicated integration. Waystation does not infer that every arbitrary process is a coding agent.


## Managed providers and GitHub Copilot

The shared provider catalog (`shared/agentProviders.ts`) declares each managed adapter and its capabilities. The managed runner registry supplies the implementation. Launching, chat, approvals, interruption, history/recovery, model changes, templates, schedules, skills, context docs, MCP servers, notifications, team worktrees/task delivery, output review and runaway protection all consume the common runner lifecycle. Provider selectors enumerate the catalog rather than a fixed Claude/Codex pair.

**Claude models.** The Claude model menus list what your signed-in Claude Code reports, checked again every hour and after each Claude Code update. Agents run on your installed Claude Code when it is newer than the copy inside the Agent SDK, since an older copy cannot run newer models. Set `WAYSTATION_CLAUDE_ENGINE=bundled` to always use the SDK's copy. A model newer than the price list is estimated at the highest price in its family, so spend caps still count it, until it is added to `daemon/usage/pricing.ts`.

GitHub Copilot uses the official `@github/copilot-sdk` with its bundled runtime. Open **New agent** and choose **Copilot (Agent SDK)**, or choose Copilot for a team member or scheduled task. Model choices come from your signed-in Copilot account; custom model names remain available.

If the SDK reports that you are signed out, use **Sign in to Copilot** in the launch form or **Usage & schedules / Setup checks / GitHub Copilot**. Waystation uses the SDK's browser sign-in flow in a session with no tools and sends no model prompt. VS Code and the standalone SDK may use separate sign-ins. Credentials stay in Copilot's credential store and are never returned to the browser or saved in Waystation history.

The Usage page and `/usage` show the account allowances returned by Copilot, including reported percentages and reset times. Managed sessions report model, input/output/cache tokens and context utilization. Live usage samples are saved locally and deduplicated by event id. Copilot's premium-request multiplier is not a dollar amount; Waystation does not apply Claude/OpenAI API prices to Copilot subscription usage. External editor runtimes remain process observations; their per-conversation metrics cannot be inferred from the process list.

Copilot supports editable pre-tool approvals, permission review, questions to the operator, cancellation and session recovery through the SDK. Claude plugin bundles and CLI handoff remain provider-specific capabilities; use shared skills/docs/MCP and managed Copilot sessions for those workflows. Team file tools check worktree paths and private state, as with the Claude adapter; shell commands are not a security boundary.

A newly detected arbitrary executable cannot gain an unknown messaging, session or billing API through detection alone. ACP-compatible agents can now use the shared adapter described below without changes to application code. Adding a process discovery rule alone still supplies visibility only.

## Dynamic provider connections

Waystation refreshes its provider registry every ten seconds. Installed Gemini CLI (`gemini --acp`), OpenCode (`opencode acp`), Qwen Code (`qwen --acp`) and Goose (`goose acp`) register automatically from PATH, including supported Windows npm shims. Their usual user configuration files also trigger registration; a missing executable is shown as unavailable. They use their existing sign-in. Installation creates a provider choice, not a running session: select **New agent / Gemini CLI**, for example, to launch one. Sign in using the agent's own CLI first. The installed version must support the documented startup command and ACP v1.

Custom ACP agents configured in Zed's `agent_servers` are imported automatically from `~/.config/zed/settings.json` and `%APPDATA%/Zed/settings.json`. Only existing local command definitions are imported; registry entries requiring downloads are not installed or executed during discovery. JSON comments and trailing commas are accepted.

For other ACP-compatible tools, open **Usage & schedules / Setup checks / Connected agent providers / Connect another ACP agent**. Enter its executable and documented argument array once. Alternatively, edit `%LOCALAPPDATA%/agent-tower/providers.json` (`AGENT_TOWER_HOME` overrides the directory) or `~/.waystation/providers.json`:

```json
{
  "providers": [
    {
      "id": "my-agent",
      "label": "My coding agent",
      "command": "C:/Tools/my-agent.exe",
      "args": ["--acp"]
    }
  ]
}
```

Arguments are separate strings, never a shell command. An optional `env` object is forwarded to the subprocess but excluded from provider API responses. Keep credentials in the agent's own sign-in store where possible. Provider IDs must be unique lowercase names and cannot replace native integrations. File edits update the running app without rebuilding or restarting. Invalid edits retain the last valid configuration and show a setup message. Removing a provider prevents new launches; its existing sessions keep running. Configuration changes apply to subsequent launches.

The shared ACP v1 runner supplies persistent messaging, streamed agent/tool events, approve/deny permission requests, cancellation, stop, file services, model selection when exposed as session configuration, and recovery when `loadSession` is advertised. It forwards shared skills/docs instructions and MCP connections, including the team bridge and notification tools. Teams, schedules, templates, history, output review and runaway protection use the same managed lifecycle as native adapters. A provider must support the relevant protocol feature; unsupported recovery or model selection produces an explicit explanation. ACP approvals do not support rewriting tool arguments. Shell commands remain outside the file-tool worktree guard.

Context utilization is shown when the agent reports it. ACP's experimental token usage field has inconsistent per-turn/session semantics across implementations. Set `"usageMode": "turn"` or `"usageMode": "session"` only when the agent documents its reporting scope; the connection form offers both. Otherwise, raw readings appear in agent details without being added to usage totals. Declared usage is persisted, cumulative reports are differenced, and per-turn reports are added individually. Context occupancy is never counted as consumed tokens. Missing reports are labeled unavailable. Account quotas and dollar costs are not inferred from ACP; those still require a provider-specific account adapter.

See the [Gemini ACP documentation](https://geminicli.com/docs/cli/acp-mode/) and [ACP protocol](https://agentclientprotocol.com/protocol/overview) for the underlying interfaces. Non-ACP tools continue to require an adapter; Waystation never treats an arbitrary executable as protocol-compatible merely because it is running.
