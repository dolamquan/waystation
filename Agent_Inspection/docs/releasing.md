# Releasing the Waystation desktop app

Waystation ships as a Windows installer (`Waystation-Setup-<version>.exe`). Users download it, run it, and get a Start menu entry, a desktop shortcut and automatic updates. They do not need Node.js, npm or Git.

## How the installed app works

| Part | Where it lives after install | Notes |
| --- | --- | --- |
| Electron shell | `%LOCALAPPDATA%\Programs\Waystation\Waystation.exe` | Per-user install, no admin prompt |
| Daemon and UI | `…\resources\app\` | Shipped as plain files (no asar) so MCP helpers, hooks and skills can be read from disk |
| Node.js runtime | `…\resources\node\node.exe` | Pinned in `scripts/fetch-node.mjs`, checksum-verified; runs the daemon, hooks and agent CLIs |
| User data | `%LOCALAPPDATA%\agent-tower\` | Unchanged from source installs, and kept on uninstall |

Packaged mode is detected with `app.isPackaged` (`desktop/packaging.mjs`). In that mode the UI is never rebuilt, and Claude hooks call the bundled `node.exe` (`WAYSTATION_HOOK_NODE`), so they work without Node on PATH.

## Build an installer locally

```powershell
cd Agent_Inspection
npm ci
npm run dist:win                    # builds release\Waystation-Setup-<version>.exe
npm run desktop:verify:installed    # runs the packaged app with no Node on PATH and checks it end to end
```

`dist:win` builds the UI, downloads the pinned Node runtime into `build\node\` (cached), renders `build\icon.png` if it is missing, and runs electron-builder with `electron-builder.yml`. It never uploads anything.

To try the real install flow, run the `.exe` from `release\`. Windows shows a SmartScreen warning for unsigned builds (**More info → Run anyway**).

## Automatic updates

Installed apps update themselves from a feed (`desktop/updates.mjs`, using electron-updater):

- They check at startup and every 6 hours, and download a newer version in the background.
- When it is downloaded, Windows shows **Waystation update ready**, and the tray menu shows **Restart to update to X.Y.Z**. Restarting goes through the normal quit (managed agents are stopped cleanly; you are asked first if any are running), installs silently and reopens Waystation.
- If you do not restart, the update installs the next time you quit from the tray.
- **Waystation → Check for updates…** in the window menu (or **Check for updates** in the tray) checks right away and tells you the result.
- Every check, download and error is logged to `%LOCALAPPDATA%\agent-tower\logs\desktop-updates.log`.

The feed is set by `publish` in `electron-builder.yml` and is baked into each installer as `resources\app-update.yml`. The default is GitHub Releases of `dolamquan/waystation`. Only versions higher than the installed one are offered, so every release needs a new version number.

Two environment variables change this without rebuilding:

| Variable | Effect |
| --- | --- |
| `WAYSTATION_UPDATES=off` | No update checks |
| `WAYSTATION_UPDATE_URL=https://host/path/` | Use a static (generic) feed at that URL instead of the built-in one. Plain `http` is allowed only for `localhost`, for testing |

## One-time setup

1. Commit and push `.github/workflows/release-desktop.yml` (at the repository root) to `main`. Tags only trigger workflows that are on GitHub.
2. Keep the repository **public**. Installed apps read GitHub Releases anonymously. For a private repository, use a generic feed instead (below). Do not add a token to `electron-builder.yml`: it would ship inside every installer.
3. No secrets are needed: the workflow publishes with its built-in `GITHUB_TOKEN` (`permissions: contents: write`). Under **Settings → Actions → General**, Actions must be allowed (they are).
4. To publish from your own machine instead (`--local`), create a fine-grained token with **Contents: read and write** on this repository, and set it for the session: `$env:GH_TOKEN = "<token>"`.

## Cut a release

From `Agent_Inspection`, with all your changes committed:

```powershell
npm run release -- patch --dry-run   # checks everything, changes nothing
npm run release -- patch             # or minor, major, or an exact version such as 0.2.0
```

This bumps the version in `package.json` and `package-lock.json`, commits `chore: release vX.Y.Z`, tags `vX.Y.Z`, and pushes the branch and the tag. The **Release desktop app** workflow then type-checks, scans for secrets, builds and verifies the installer, and publishes `Waystation-Setup-X.Y.Z.exe`, its `.blockmap` and `latest.yml` to a GitHub release. Installed apps find it at their next check (startup, every 6 hours, or **Check for updates**).

The script stops before changing anything if the working tree has uncommitted changes, HEAD is detached, the tag already exists, the version is not newer, or the release workflow is not committed.

To build and publish from this machine instead (any working tree; needs `GH_TOKEN`):

```powershell
$env:GH_TOKEN = "<token>"
npm run release -- patch --local
```

It bumps the version, runs `dist:publish`, and creates the GitHub release and its tag. Commit the version bump afterwards; the script prints the command. If the build fails, the version bump is undone.

## Self-hosting the feed (private repository or no GitHub)

Any static HTTPS location works: S3, Cloudflare R2, Azure Blob, Netlify or your own web server.

1. In `electron-builder.yml`, replace the `publish` entry with:
   ```yaml
   publish:
     - provider: generic
       url: https://updates.example.com/waystation/
   ```
2. Run `npm run release -- patch`. With a generic feed it always builds locally and does not upload.
3. Upload these files from `release\` to that URL, `latest.yml` last (installed apps read it first): `Waystation-Setup-X.Y.Z.exe`, `Waystation-Setup-X.Y.Z.exe.blockmap`, `latest.yml`.

Apps installed from a GitHub-feed build keep using GitHub until they install a build made with the new feed. To move them, publish one last GitHub release built with the generic feed.

## First update of an installed 0.1.0

The 0.1.0 installer already points at GitHub Releases of `dolamquan/waystation`, but nothing has ever been published there, so every check fails with "No published versions on GitHub". That 0.1.0 also logs only to a console you cannot see and has no restart prompt.

After the first release (for example 0.1.1) is published:

- 0.1.0 finds it at its next startup check (or within 6 hours) and downloads it. It then shows a Windows notification and installs when you choose **Quit Waystation** from the tray. Closing the window only hides it to the tray.
- Or install it right away: download `Waystation-Setup-0.1.1.exe` from the GitHub release and run it. Your data in `%LOCALAPPDATA%\agent-tower` is kept.

From 0.1.1 on, you get the tray **Restart to update** entry, the notification, **Check for updates…** and the log file.

## Verify an update

1. Publish version N+1 while version N is installed.
2. Open Waystation, then use **Waystation → Check for updates…**. The tray should show **Downloading update…**, then **Restart to update to N+1**.
3. Choose it. Waystation quits, installs and reopens. The version shows in **Desktop setup**.
4. If anything goes wrong, read `%LOCALAPPDATA%\agent-tower\logs\desktop-updates.log`. Common errors: "No release has been published to the update feed yet" (nothing published, or the release is a draft or prerelease), "HTTP 404" (`latest.yml` missing from the release or feed).

To test a feed without publishing, serve a `release\` folder locally (`npx http-server release -p 8080`) and start the installed app with `$env:WAYSTATION_UPDATE_URL = "http://localhost:8080/"`.

## Code signing (recommended before a public launch)

Unsigned installers work but show a SmartScreen warning. Auto-update does not need signing: electron-updater checks the installer's signature only when `app-update.yml` names a publisher, and unsigned builds do not. Once you sign, keep the same certificate subject, because signed apps reject updates from a different publisher. To sign, add these repository secrets:

- `WIN_CSC_LINK`: the code-signing certificate (`.pfx`) as base64, or an HTTPS URL to it
- `WIN_CSC_KEY_PASSWORD`: its password

Microsoft's Azure Trusted Signing is the cheapest option for individuals. electron-builder supports it through `win.azureSignOptions` in `electron-builder.yml`.

## Updating the bundled Node runtime

Change `BUNDLED_NODE_VERSION` in `scripts/fetch-node.mjs` to a newer Node 22 LTS release, then run `npm run desktop:node` and `npm run desktop:verify:installed`.

## Size

The installer is about 290 MB. Most of it is the Claude Agent SDK's bundled `claude.exe` and the GitHub Copilot SDK runtime, which managed Claude and Copilot agents need.
