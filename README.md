<div align="center">

<img src="Agent_Inspection/web/public/waystation-mark.svg" alt="Waystation logo" width="64" height="64" />

# Waystation

A local workspace for monitoring, steering and coordinating the coding agents running on your machine.

Windows 10 and 11 &nbsp;·&nbsp; Node.js 22.20+ &nbsp;·&nbsp; Runs locally &nbsp;·&nbsp; Early preview

[Quick start](#quick-start) &nbsp;·&nbsp; [Features](#features) &nbsp;·&nbsp; [Architecture](#architecture) &nbsp;·&nbsp; [Documentation](#documentation) &nbsp;·&nbsp; [Issues](https://github.com/dolamquan/waystation/issues)

<br />

<img src="Agent_Inspection/docs/screenshots/home-2026-11.png" alt="Waystation home screen" width="900" />

</div>

## Overview

Running several coding agents at once usually means juggling terminal tabs, editor panels and permission prompts. Waystation brings Claude Code, Codex, GitHub Copilot and ACP-compatible agents into a single view that shows which agents are working, which are waiting, and which need a decision, and lets you act on them directly.

Beyond observing sessions, Waystation can launch agents in real terminals on a shared canvas, run mixed-provider teams in isolated git worktrees, review agent changes before they land, and build, deploy and evaluate custom agents. Everything runs on your machine; the dashboard is served from `127.0.0.1` behind a per-run access token.

> [!NOTE]
> Waystation is an early preview. It is ready to clone and try, but expect rough edges. Bug reports and feedback are welcome in [Issues](https://github.com/dolamquan/waystation/issues).

## Features

### Unified agent overview

Claude Code, Codex and GitHub Copilot have native integrations. Gemini CLI, OpenCode, Qwen Code, Goose and any [ACP v1](https://agentclientprotocol.com) agent register automatically once installed. Other runtimes such as Aider, Cursor Agent, Amp and Cline are detected from the process list, and custom discovery rules can be added for anything else.

Live sessions appear on the **station**, a node canvas grouped by project folder. Subagents branch from their parent, teams are drawn as framed groups, and pending tool calls can be approved in place. A *While you were away* summary reports what finished, what failed and who is waiting.

<div align="center">
<img src="Agent_Inspection/docs/screenshots/overview-2026-11.png" alt="Agent overview showing a sample crew, a team frame and a pending approval" width="900" />
</div>

### Approvals and control

- Hold an agent's next tool call, then approve it, edit its input, or deny it with an instruction.
- Send messages, interrupt, stop, delegate work to a new agent, or attach skills.
- Message queues persist across restarts and never resend automatically after an uncertain delivery.
- `N` jumps to the next item that needs attention; `Ctrl K` opens the command palette.

### Console board and canvas

Open real Claude Code, Codex and shell terminals as tiles, arranged in **Tiles**, **Focus** or **Canvas** layouts. The canvas also holds sticky notes, sketches, images, a Monaco-based file editor, browser previews and git worktree managers. Several agents can be launched at once, and running sessions can message each other through channels.

<div align="center">
<img src="Agent_Inspection/docs/screenshots/console-canvas-2026-11.png" alt="Console board in Canvas mode with the drawing toolbar and terminal tiles" width="900" />
</div>

### Code review

Each agent tile has a review panel showing per-turn diffs ranked by risk. Add line comments and send them back to the agent as one message, approve or revert changes, require a review before commits, or request a second opinion from another reviewer. In review mode, every edit and shell command is held for approval before it runs. Approved reviews, context and tasks can sync with an Obsidian vault or Notion.

### Agent teams

Assign one goal to a team that mixes providers, for example a Claude lead, a Codex builder and a Copilot reviewer. Members share a task board and message channel, each works in its own git worktree and branch, and deliverables collect in an **Outputs** tab. Teams have wake-up budgets and time limits, and nothing is merged until you choose to merge it.

### Software factory

Configure a reusable planner, builder and reviewer pipeline per project, with required checks, approval points and repair limits. Queue scoped requests with acceptance criteria, approve plans, inspect branch diffs and check results, then accept and merge a candidate explicitly.

### Agent platform

The **Architecture** workspace is for designing, deploying and evaluating purpose-built agents:

- Choose a coding runtime or an OpenAI, Anthropic or compatible API model, with keys stored separately from the design.
- Attach versioned skills, JavaScript and HTTP tools, SQLite or PostgreSQL memory, Tavily search and service connections.
- Deploy immutable versions with persistent conversations, a durable run queue, traces and downloadable artifacts.
- Trigger runs on a schedule, from webhooks, from workspace events such as new commits or finished agent turns, from Telegram and Slack bots, or from other coding sessions through the Waystation MCP server.
- Store credentials centrally, run tools in local JavaScript or Docker sandboxes, and evaluate agents against versioned datasets with deterministic, code and LLM evaluators.

A [hosted deployment](Agent_Inspection/docs/hosted-agent-platform.md) adds OIDC sign-in, organization roles and per-organization workers.

### Cost and safety controls

- Every agent shows its model, estimated cost and context usage.
- A runaway guard intervenes on repeated tool calls, error bursts or a per-agent budget, escalating one step at a time.
- A daily spend cap, per workspace or per project, holds schedules and factory stages when reached.
- Waystation warns when two agents edit the same file and can move one of them into its own worktree.

### Session history

Search past conversations, inspect recorded activity and diffs, mark work as verified, and resume a closed Claude or Codex session with its original context. Any session can be handed off to the real CLI in a Windows Terminal tab.

### Remote access

Optional remote access pairs a phone or second computer over Tailscale. Each device is granted View, Triage or Full permissions, and Waystation never opens a port to your network. See the [remote access guide](Agent_Inspection/README.md#remote-access-optional).

## Quick start

Waystation can be installed from the Windows installer or run from source.

### Option 1: Download the installer

1. Open the [latest release](https://github.com/dolamquan/waystation/releases/latest) and download `Waystation-Setup-<version>.exe`.
2. Run the installer. It installs for the current user only, so no administrator prompt appears, and you can choose the install folder.
3. Windows may show a SmartScreen warning because the installer is not code-signed. Select **More info**, then **Run anyway**.
4. Waystation starts when setup finishes, and adds a Start menu entry and a desktop shortcut.

The installer bundles its own Node.js runtime, so Node.js and npm are not required. You still need the agents you want to use, such as Claude Code, installed and signed in, and Git for teams and worktrees. Installed copies check for updates at startup and every six hours, download new versions in the background, and install them on the next restart. You can also check manually from **Check for updates** in the tray menu.

Uninstalling Waystation from **Settings → Apps** keeps your data in `%LOCALAPPDATA%\agent-tower`. Delete that folder for a complete removal.

To build the installer yourself from source, run `npm ci` and then `npm run dist:win` in `Agent_Inspection`. The installer is written to `Agent_Inspection\release\`. See the [release guide](Agent_Inspection/docs/releasing.md) for details.

### Option 2: Run from source

#### Requirements

| Requirement | Notes |
|---|---|
| Windows 10 or 11 | macOS and Linux are not supported yet |
| [Node.js](https://nodejs.org) 22.20 or newer | Check with `node --version` |
| [Git](https://git-scm.com) | Required for teams and worktrees |
| [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) | Installed and signed in with your own account |
| Codex CLI, GitHub Copilot, Gemini CLI or another ACP agent | Optional; only for the providers you plan to use |

#### Install and run

```powershell
git clone https://github.com/dolamquan/waystation.git
cd waystation/Agent_Inspection
npm ci
npm run desktop
```

Waystation opens in its own window. On first launch, the setup screen checks your installed tools and explains how to connect agent accounts; missing optional tools do not prevent it from running. The first `npm ci` downloads Electron (about 100 MB) and builds the native terminal module, so it can take a few minutes.

To use a browser instead of the desktop window:

```powershell
npm start               # build the UI if needed, start Waystation and open the browser
npm start -- --no-open  # start without opening a browser; run `npm run open` later
```

Closing the desktop window keeps Waystation running in the system tray. Choose **Quit Waystation** from the tray menu to stop it.

### Connect existing Claude Code sessions

Click **Install hooks** in the top bar. Waystation backs up `~/.claude/settings.json` and adds a small hook so it can display, intercept and instruct the Claude Code sessions you already run in a terminal or VS Code. **Remove hooks** reverses the change. If Waystation is not running, Claude Code behaves as it normally does.

### Connect agents to the Waystation MCP server

Sessions launched from Waystation receive its [MCP server](Agent_Inspection/docs/waystation-mcp.md) automatically, which lets them create notes and tiles, open files and previews, and run deployed agents. To connect agents you start yourself:

```powershell
npm run mcp:configure -- --apply
```

## Control levels

| Level | Applies to | Live view | Intercept and instruct | Stop |
|---|---|---|---|---|
| Full control | Agents launched from Waystation (Claude, Codex, Copilot, ACP) | Yes | Yes, according to adapter capabilities | Yes |
| Hook control | Your own Claude Code sessions in a terminal or VS Code | Yes | Yes, once hooks are installed | Yes |
| Observe only | Editor-hosted Codex threads and other detected runtimes | Yes | No | Standalone CLIs only |

## Architecture

```
 Claude Code     hooks, SDKs, ACP, PTY       +--------------------+    HTTP + WebSocket    Desktop app
 Codex       --------------------------->    | Waystation daemon  | <-------------------> or browser UI
 Copilot, ACP <--- approvals, messages ---   | (127.0.0.1 only)   |     token-protected
                                             +--------------------+
                                                       |
                                                 local SQLite
                                           %LOCALAPPDATA%\agent-tower
```

- A local daemon (Node.js and TypeScript) discovers sessions from Claude Code's session registry and transcripts, Codex rollouts, and a process scan backed by a shared discovery catalog.
- Managed agents run through native Claude, Codex and Copilot adapters or a shared ACP v1 adapter.
- Console tiles are real pseudo-terminals (`node-pty`) streamed to the UI.
- The UI is built with React and served to an Electron window or a browser.
- Runtime data, including the database, the per-run token and settings backups, is stored in `%LOCALAPPDATA%\agent-tower`, outside your repositories.

## Troubleshooting

**`npm ci` fails or Electron does not download.** Confirm Node.js 22.20 or newer and that you are in the `Agent_Inspection` folder. Behind a proxy, Electron may need `ELECTRON_MIRROR` or npm proxy settings.

**Claude Code sessions do not appear.** Sessions started before hooks were installed need a restart. If `claude.exe` is not in the npm global folder or on `PATH`, set `AGENT_TOWER_CLAUDE_EXE` to its location.

**An installed agent is not listed as a provider.** Gemini CLI, OpenCode, Qwen Code and Goose register from `PATH` within about ten seconds. For other ACP agents, use **Usage & schedules → Setup checks → Connected agent providers → Connect another ACP agent**.

**A team rejects the project folder.** The folder must be the root of its own git repository. Select **Set up git** in the New team dialog if it is not one yet. Worktrees only contain committed files.

**Resetting Waystation.** Remove hooks if you installed them, quit Waystation, and delete `%LOCALAPPDATA%\agent-tower`.

See the [desktop guide](Agent_Inspection/docs/desktop.md) for more detail.

## Known limitations

- Windows only for now.
- Team worktrees prevent accidental overwrites but are not a security boundary. Members run as your Windows user, and shell commands are not covered by the file guard.
- Managed agents load your user-level Claude settings, including plugins, MCP servers and global hooks, which can make each turn slower and more expensive.
- Costs are estimates at list price. Subscription plans, including Copilot premium requests, are billed differently.
- Process discovery shows that a runtime is running, not its individual conversations. Managed controls require a native adapter or ACP.

## Development

```powershell
cd Agent_Inspection
npm run daemon:dev   # daemon that also trusts the Vite dev server
npm run dev:web      # Vite dev server on http://127.0.0.1:5173
npm run attach       # text console that follows an agent or team
npm test             # Vitest unit and integration tests
npm run typecheck
```

## Documentation

| Topic | Guide |
|---|---|
| Full feature reference, security model and project layout | [Agent_Inspection/README.md](Agent_Inspection/README.md) |
| Desktop setup, updates and configuration | [docs/desktop.md](Agent_Inspection/docs/desktop.md) |
| Code review, Obsidian and Notion | [docs/code-review.md](Agent_Inspection/docs/code-review.md) |
| Git worktrees on the canvas | [docs/git-worktrees.md](Agent_Inspection/docs/git-worktrees.md) |
| Software factory | [docs/software-factory.md](Agent_Inspection/docs/software-factory.md) |
| Architecture workspace | [docs/architecture-workspace.md](Agent_Inspection/docs/architecture-workspace.md) |
| Agent platform, triggers and deployments | [docs/agent-platform.md](Agent_Inspection/docs/agent-platform.md) |
| Secrets, sandboxes and evaluation | [docs/agent-evaluation.md](Agent_Inspection/docs/agent-evaluation.md) |
| Waystation MCP server | [docs/waystation-mcp.md](Agent_Inspection/docs/waystation-mcp.md) |

## Feedback

If something breaks, is unclear, or could work better, please [open an issue](https://github.com/dolamquan/waystation/issues). Screenshots are especially helpful.

## License

A license has not been chosen yet. Until one is added, you are welcome to clone and try Waystation, but please ask before redistributing or reusing the code. The bundled [Geist](https://github.com/vercel/geist-font) and [Source Sans 3](https://github.com/adobe-fonts/source-sans) fonts are licensed under the SIL Open Font License (`Agent_Inspection/web/public/fonts/`).
