# Foundry

Turns ideas into checked branches or pull requests, using Claude and Codex on your own subscriptions.

```
idea → plan (agent asks, you review) → approve (you) → build (agent) → check (no network) → review (other agent) → push / pull request → merge
                                             ▲            │                    │
                                             └────────────┴─ up to 2 repairs ──┘
```

The code is in `daemon/foundry`. Everything happens in Waystation's **Foundry** tab:

1. **Add repo.** Pick a repo on GitHub, or give the folder of one on this machine, and the command that checks it. Agents only see
   committed work.
2. **New idea.** Describe it roughly. An agent reads the repo, asks up to 3 questions at a time, and writes a plan split into
   tickets. Ask for changes as often as you like. Nothing is built until you approve. **New ticket** skips this step.
3. **Start Foundry.** It works through everything approved until you stop it. Ready work goes to whichever agent is free: Claude
   first for plans and reviews, Codex first for builds, each standing in for the other, one run per agent at a time.
4. **Connect phone** (optional). Send ideas, answer, approve and get alerts in Telegram. See below.
5. **Merge.** Open a ticket for its branch, diff, errors, timeline and what the agent did in each run. Foundry says whether it
   would merge the work or why you should look first; you decide.

A ticket that builds on another starts from that ticket's branch as soon as it is finished, so the queue does not wait for you
to merge. Foundry merges them in order. If the first is redone or changed after that, start the second over as well.

**Review.** Once the checks pass, the agent that did not write the work compares it with the ticket. Problems that must be fixed go
back to the builder, within the same two repairs; smaller notes are only recorded. If the reviewer still objects after that, the
ticket waits for you: read its findings, then try again or choose **Publish it anyway**. When no second agent is signed in, or it will
be out for more than 6 hours, the work is published and marked as not reviewed. Work that a reviewer already sent back is never
published that way: it waits for you. `reviewers: []` in `config.yml` turns reviews off.

**Which model.** The planner marks each ticket as simple, normal or hard, and the plan you approve shows it. Simple tickets are built by
a cheaper model, hard ones by the strongest, and the rest by the agent's everyday model. Every repair moves one step up. Reviews
never use the cheaper model. If your plan does not include a model, or its own limit is used up, the agent's everyday model does the
work. Each run in a ticket shows the model Foundry asked for. To choose yourself, in `config.yml`:

```yaml
models:
  codex: { simple: gpt-6-luna, hard: gpt-6.2-astra }   # the defaults; normal is what the agent itself picks
  claude: { simple: haiku, hard: default }             # "default" means the agent's own choice
  # codex: gpt-6.2-sol                                 # or one model for everything
```

**Lessons.** An agent that was corrected by a check, a reviewer or you writes down what would have prevented it. Once you
approved the plan or the work is merged, later work in that repo starts with that lesson. With `merge: false` Foundry cannot see that, so
only plans and you add lessons. **Lessons** lists them: forget the wrong ones and add your
own. A repo keeps about 30; yours are never dropped. Lessons from a merge you undo are forgotten. The reviewer only gets the ones
you wrote, so one agent cannot talk another into going easy.

**Your share of the plans.** After each run Foundry reads how much of the plan is used, where the agent reports it. From 70% of the
5-hour limit or 90% of the weekly one, that agent rests until the limit resets, so the rest stays yours. Change this with
`stopAtPercent` and `stopAtWeeklyPercent` under `limits` in `config.yml` (100 uses everything), or press **Use it now**. One run can go
past the level, and what you use yourself only shows up after Foundry's next run.

Codex reports its use after every run. Claude gives a percentage only once Anthropic sends a usage warning, so Claude may pass 70%
before Foundry can know. Until then the tab says its use is not reported.

**Staying on.** Foundry is its own process, so closing Waystation does not stop it. While it is switched on, Waystation starts
it again after a crash or reboot, but only once Waystation itself is open. Stopping it with Ctrl+C or a service manager
does not switch it off; use **Stop Foundry**. Stop Foundry before updating or uninstalling the
installed app, because it runs on the app's own copy of Node.

**Merging.** Foundry judges finished work from its actual diff. These always need you: sign-in, secrets, payments, database structure,
dependencies, automation, deployment, instructions for agents, how the repo is built or checked, deleted files, weaker tests, more than
400 changed lines or 25 files, code that runs other programs, and work without a second agent's review. The reviewer can add a reason,
never remove one. Add your own paths per repo with `risky: ["src/pricing/**"]`.

At first Foundry only says "I would merge this". Agree and it merges; disagree and the count starts again. After 10 agreements in a
row you can let it merge low-risk work by itself, and take that back at any time. Before every merge it runs the checks on the
work together with the newest main, and on GitHub it also waits for the repo's own checks. `merge: false` leaves all merging to you.

If main's own checks fail after a merge (`publish: github` only), work in that repo stops, merging by itself is switched off, and you choose:
**Undo the merge** or **It is fine, carry on**. Undoing adds a commit that takes the work back out; nothing is erased.

These rules look for known patterns, so they can miss something. Protect what really matters on GitHub as well.

If the repo is an ordinary folder with main checked out, Foundry does not change it under your hands. Merge there yourself with
`git merge foundry/ticket-N`; Foundry notices.

**Archive.** The dashboard shows the 100 most recent tickets, and always everything that is unfinished or needs you. **Archive** on a
ticket, or **Archive all finished**, takes finished work off it sooner. Nothing is deleted: **Show archive** lists it with its full history.
A ticket comes back by itself if something happens to it, for example when main breaks after its merge.

**Stepping in.** Open a ticket and choose **Change something or take over**:

- *Send to the agent* corrects it, also while it is building or after it finished. The work so far is kept.
- *Take over* puts the work so far on `foundry/ticket-N` and waits. Commit and push there, then **Hand it back**: your work goes
  through the same checks and review.

**Backups and alerts.** Foundry copies its tickets, history and settings once a day to `~/.foundry/backups` and keeps 14. A daily
summary comes to your phone at 8:00 if there is anything to say. Under `upkeep` in `config.yml` you can set `summaryHour`,
`backupDir`, `keepBackups` and `heartbeatUrl`, an address at an outside service that warns you when the machine goes silent.

To run it around the clock on a spare laptop, see [foundry-server.md](foundry-server.md).

**Pause** starts nothing new but stays on, so your phone still works. **Stop Foundry** switches everything off, the bot included.

## Phone

Press **Connect phone**, paste a token from Telegram's @BotFather, and send the bot the one-time code it shows. Then:

- Send any text as an idea. Questions, plans, stuck tickets and finished work come to you with buttons to act on.
- Plans too long to read comfortably on a phone (about four full messages) have to be approved in the tab.
- Merge, undo a merge, or let Foundry merge low-risk work, with the buttons on its messages.
- `/steer 5 use the existing client`, `/takeover 5`, `/handback 5`.
- `/status`, `/show 5`, `/stop 5`, `/retry 5`, `/pause`, `/resume`, `/help`.

The bot runs inside Foundry and answers only while Foundry is on and the machine is awake and online. Messages sent in the
meantime are handled when it returns, for up to a day. It obeys only the linked account, and strangers get no reply. Bot chats
are not end-to-end encrypted, so Telegram can read your ideas and plans. The token stays in `secrets/telegram.json`.

## Set up

Needs Node 22.18 or newer, git and Docker 28 or newer. Run these from the Waystation folder (`Agent_Inspection`).

```sh
npm install
npm run foundry -- init            # creates ~/.foundry (or $FOUNDRY_HOME)
npm run foundry -- images          # builds the containers
npm run foundry -- login codex     # a separate login, just for Foundry
npm run foundry -- login claude    # asks for a token from `claude setup-token`
```

If something on the machine inspects HTTPS (AVG, a company proxy), see `daemon/foundry/docker/ca/README.md` first.

**Add repo** in the tab writes to `config.yml`, which you can also edit by hand; changes apply right away. Checks can live there
under `rules`, or in a `.foundry.yml` on the repo's main branch:

```yaml
setup: npm ci               # may use package registries
checks:                     # no network
  - { name: test, run: npm test }
```

**GitHub.** With `publish: branch`, Foundry only pushes `foundry/ticket-N` to the remote. With `publish: github`, it opens a pull request
and needs its own GitHub App. **Add repo → On GitHub** creates it: press the button, confirm on GitHub, and choose which repos it may
use. Foundry saves the key in `secrets/github-app.pem`.

That needs a browser on the machine Waystation runs on. For a second machine, open the App's settings on GitHub, choose **Generate a
private key**, and enter the App ID and that key under **I already have a GitHub App**. To do it all by hand, create an App with **Contents** and **Pull requests** set to read and write, **Checks** and
**Commit statuses** set to read-only, and no webhook. Install it on the repos you choose, put its ID under `github.appId`, and save its key as `secrets/github-app.pem`.

## Several computers

Any computer can be the **center**: Foundry runs there, and it keeps the tickets, repos and logins. Others can **help** it, and need only
Waystation, Docker and the container images (`npm run foundry -- images`). You choose each computer's role
under **Foundry → Computers** and can change it later. Tickets do not move with it: they stay on the computer where they were made.

1. On the center, turn on **Remote access**, so the helper can reach it over your private network.
2. On the center: **Foundry → Computers → Add a computer**. It shows its address and a code that works once, for 10 minutes.
3. On the helper: open its own Waystation, **Foundry → Computers → Helper**, and enter that address and code.

A helper takes work only when it is plugged in and nobody has touched it for 10 minutes, or always if you choose so. It uses at most
half of its processor. When you come back, the current job finishes but no new one starts; **Stop helping now** ends it at once.
It stays awake during a job, but its own sleep settings apply in between, and it cannot help while asleep or while Waystation is closed.
Telling whether a computer is in use works on Windows; on Linux, choose **Always**.

- **Tests** go to a free helper first. If it disappears, the center runs them instead.
- **Claude** jobs go to a helper when the center is already busy. If the helper disappears, the job starts over, and the
  ticket does not count it as a failure.
- **Codex** always runs on the center. Its login renews itself during a job, and would be lost if the helper vanished then.

There is still one Claude job and one Codex job at a time, because your plans' limits are shared. Helpers mostly save the center work
and let tests of several tickets run side by side.

## Use

```sh
npm run foundry -- run                       # keep this running
npm run foundry -- add daemon/foundry/examples/ticket.yml
npm run foundry -- approve 1
npm run foundry -- list
```

`npm run foundry -- help` lists the rest.

## What keeps it safe

- Agents run in throwaway containers with no privileges and no view of this machine. Their only way out is a proxy that
  allows the model APIs and package registries (`daemon/foundry/docker/proxy/`).
- Work comes back as a patch. Foundry turns it into a commit without ever checking it out here.
- GitHub credentials never enter a container.
- Checks come from your `config.yml` or the main branch, so a ticket cannot loosen its own. After fixing them there, use `retry <id> --fresh`.
- Approval covers the exact ticket text.
- A helper gets one job at a time with the repo it is about, and the Claude token if it is a Claude job. It has a key of its own that
  opens nothing else in Waystation; **Remove** ends it. The center trusts a helper's results, so add only computers you own.

**What it cannot prevent:** an agent's container holds that vendor's login, and code running there could read it. That includes
the reviewer, which may run the code it reviews. Use
only repos and dependencies you trust. A ticket can also change what `npm test` does, so read the diff before merging.

**Before using `publish: github`:** GitHub Actions run on a pull request before you have read it. Make sure workflows
triggered by `foundry/**` branches get no secrets and a read-only token.

## When things go wrong

| | |
| --- | --- |
| Usage limit | The other agent takes over, or the ticket waits for the reset. |
| Login expired | That agent is switched off. Run `login` again. |
| Checks fail | Up to 2 repairs, then `blocked`. |
| Merging fails | The ticket says why, for example a conflict. Correct it, take it over, or try again. |
| Main breaks after a merge | That repo waits until you undo the merge or carry on. |
| Bot is silent | Check that Foundry is running, then look for a **Phone** message in the tab. |
| A helper sleeps or goes offline | Its job goes elsewhere after about a minute and a half. |
| Crash or timeout | Retried after a delay; `blocked` after 3 in a row. |
| Foundry or the machine restarts | Work continues from the last finished stage. |

## Tests

`npx vitest run tests/foundry` uses fake agents and real git. `npm run foundry:test:docker` checks the isolation with real containers.
