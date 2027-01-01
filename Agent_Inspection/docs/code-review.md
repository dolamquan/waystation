# Code review and notes (Obsidian, Notion)

Waystation can show exactly what an agent changed, let you comment on it line by line, send the comments back as one message, and approve, revert or gate the work. Approved reviews, context and tasks can flow to and from an Obsidian vault or Notion.

## Review panel (on the canvas)

Every agent tile on the canvas has a **Review** button in its title bar. It opens a side panel docked to the right of the agent, which moves and zooms with it. The panel has two tabs:

- **Waiting:** with **Approve each change** switched on (review mode), every edit, file write, shell command, MCP tool and unknown tool stops here before it happens. You see it as a diff (or the command) and choose **Approve**, **Reject**, or type what to do instead and **Send instead**: the change is not made and your note reaches the agent as the reason. **Approve all** clears a queue. Reading, searching, web lookups, todo lists and subagent launches are never held.
- **Changes:** the full review workspace described below (files by risk, diff with line comments and suggestions, why each file changed, claims vs. evidence, scopes, Send to agent, Approve, Revert, Second opinion, Save as rule, commit gate).

Turn review mode on before launch (*Review mode* on a new Claude Code tile or in *Launch several consoles*; Waystation starts Claude Code with a session id it chose, so the very first change is held) or at any time with the panel's switch. Turning it off lets anything waiting go ahead. The panel opens by itself when a change waits; closing it leaves review mode on. The expand button widens the panel so files, diff and context sit side by side.

Approving each change works for Claude Code (consoles and agents Waystation runs); Codex and shells get the Changes tab only. Console sessions need the Waystation hooks; Waystation refreshes the installed hook scripts at start-up. If nobody decides within about nine minutes, Claude Code falls back to its own permission prompt in the terminal.

## Review workspace

Open an agent's **Review** panel on the canvas (Changes tab), **Review changes** on its Outputs tab, or *Review …* in the command palette. The inbox lists every agent that changed files since you last approved it, riskiest first.

A review has three columns:

| Column | What it shows |
|---|---|
| Files | Changed files sorted **by risk** or in **reading order** (types → core → API → UI → config → tests → docs), with flags, pending-comment counts and a **viewed** box. Viewing a file is remembered until its diff changes. |
| Diff | Unified or split. Click a line number to select it, Shift+click to extend, then **Comment** (or press C). Add a comment, optionally with **suggested code**. Comments stay under their lines; if the agent rewrites the code they move with it or show as **Outdated**. |
| Why this changed | For the selected file: every tool call that wrote it, the agent's last message before each edit, and the prompt of that turn. Then risk flags, **claims vs. evidence**, the checks that ran in this scope, the request and the agent's summary. |

**Safety of snapshots and reverts.** Repository-defined git filters (`filter.<name>.clean/smudge/process`) are disabled for every snapshot and revert, so a repository config written by an agent cannot make Waystation run a program. Revert and undo only touch files inside the agent's folder; deleting a symlink removes the link, never its target.

**Scopes.** *Since last review* (default) compares with your last approval. *Last turn* compares with the start of the agent's latest turn. Also *Whole session*, *Uncommitted* and *Branch*. Waystation records a snapshot of the working tree (tracked and untracked files, minus ignored ones) when it first sees a session and at the start of every turn. Snapshots are git tree objects written through a private copy of the index: your branch, index and stash are never touched, and no ref is created (git prunes them after `gc.pruneExpire`, two weeks by default). A turn whose prompt arrived from a transcript scan rather than a live hook is labelled with how late it was recorded. Changes from other agents or from you in the same folder show as *not by this agent*.

**Risk flags** are deterministic: weakened or skipped tests, deleted tests, dependency and lockfile changes, CI/build config, `.env` files, auth/session/secret code, migrations, large deletions, credential-looking lines, edits made without reading the file first, and files no recorded tool call from this agent wrote.

**Claims vs. evidence** compares the agent's final message with the diff and the recorded check results: "added tests" with no test file changed, "tests pass" with no passing run, "updated the docs" with no doc changed, failing checks, or checks that ran before the last edit.

## Feedback, approval and revert

- **Send to agent** delivers every pending comment in one numbered message (file:line, the quoted code, your comment, any suggestion). It is all or nothing, and it is refused while the agent is held at a tool approval. Agents Waystation cannot message get **Copy review** instead.
- **Approve…** records the current files as reviewed (the next *Since last review* starts here), archives sent comments, optionally tells the agent, and exports the review to Obsidian and/or Notion when enabled.
- **Revert…** puts the files changed in the current scope back to the scope's starting point (new files are deleted). A snapshot is taken first, so **Undo revert** restores the agent's version. Revert is refused while the agent is working.
- **Require review before commit** blocks `git commit`, `git push` (also `commit-tree`, `send-pack`) and `gh pr create/merge` / `gh api` in Bash and PowerShell tool calls until you approve exactly the current working tree. It works for Claude agents launched by Waystation and, after **Install hooks**, for hook-connected Claude Code sessions (reinstall hooks once to get the updated hook script). The agent is told to stop and ask for review; nothing waits on you. **It is a guardrail, not a sandbox:** an agent determined to get around it can (a script that pushes, a git alias, another shell tool, Codex sessions), so keep branch protection or a server-side check for anything that must not land unreviewed. If Waystation is not running, a gated session falls back to Claude Code's own permission prompt.
- **Approve** only succeeds for the files you were looking at: if the agent changed anything after the review loaded, you are asked to refresh first.
- **Save as rule** adds a comment to a context doc named *Review rules*; when you write the same comment twice Waystation suggests it. Attach that doc when launching agents.

## Second opinion

**Second opinion…** starts a reviewer agent (Codex, Claude or Copilot) on the same diff. It reports findings through the `submit_review_findings` Waystation MCP tool; they appear inline as **Proposed** and reach the original agent only if you **Accept into review** and send. Claude reviewers run with file-writing tools confined to an empty folder; Codex and Copilot reviewers are instructed not to modify files.

## Held edits

When Intercept holds an Edit, MultiEdit or Write call, the approvals list shows the change as a diff (raw JSON is one click away), so approving a tool call reads like reviewing code.

## Obsidian vault

Make, connect, fill and assign vaults under Library → **Notes & knowledge** or Research → **Vaults** (see [Research](research.md#obsidian-vaults)). Each agent uses the vault assigned to it, or to its folder, or the default one. Waystation reads a vault as files on disk, so Obsidian need not be running. Dot-folders (`.obsidian`, `.trash`, `.git`), symlinked folders and anything outside the vault are never read.

- Agents get `vault_search`, `vault_read` and `vault_backlinks` through the Waystation MCP (turn off with *Agents may search and read this vault*). Search also covers the text of PDFs. Note content is passed to agents as data, not instructions.
- `vault_write` (off by default) creates a new note inside the write folder (default `Waystation/`); it never overwrites, an existing title gets a number.
- With *Save each approved review*, approvals become notes in `Waystation/Reviews/` with YAML front matter (`type: agent-review`, agent, project, files, approved).

## Notion

Two independent routes:

1. **Coding agents directly:** Library → Tools & plugins → the **Notion** preset (Notion's hosted MCP at `https://mcp.notion.com/mcp`; each agent signs in with OAuth).
2. **Waystation and Architecture agents:** create an internal integration at notion.so/profile/integrations, add its secret under Architecture → App access → Notion, and share the pages and databases you want with it (••• → Connections). Tools: search, read page, read blocks, list database rows, and, as separate write permissions, append, create page and mark a row done. Writes by agents need your approval when the grant requires it. Then pick the connection in Notes & knowledge to enable review exports, linked docs and task import.

## Live context docs and task sync

- **Live context docs** link a context doc to a vault note (re-read at every launch that uses the doc) or a Notion page (refreshed every 15 minutes and on demand).
- **Import tasks** turns open checklist items in a vault note, or Notion database rows that are not done, into tasks on a team board. When the team marks one done, Waystation ticks it in the note, or sets the row's checkbox or status to Done in Notion.
