# Foundry on a spare laptop

Runs Foundry around the clock on Ubuntu Server 24.04. **Installing Ubuntu erases the laptop**, so copy off anything you want to
keep first. 16 GB of memory is comfortable; with 8 GB, set `memory: 2g` under `limits` in `config.yml`.

Do not let two machines run Foundry with the same agent logins, phone bot and repos. Press **Stop Foundry** on the old one first.

## 1. Install Ubuntu

Install Ubuntu Server 24.04 and choose **Install OpenSSH server**. With disk encryption, the laptop waits for the password after
every restart, so it cannot come back by itself after a power cut. Without it, whoever has the laptop can read its logins.
Keep it plugged in.

## 2. Set it up

Put the repo in your home folder, not in a synced one, then:

```sh
cd ~/waystation/Agent_Inspection
bash daemon/foundry/deploy/setup-ubuntu.sh
sudo tailscale up       # sign in with the same Tailscale account as your other devices
sudo reboot
```

The script installs Docker, Node 22 and Tailscale from their official sources, turns on the firewall and automatic security
updates, and keeps the laptop awake with its lid closed. Updates to the system core need a restart now and then: `sudo reboot`.

After the restart, in the same folder:

```sh
npm run foundry -- init
npm run foundry -- images
npm run foundry -- login codex      # new logins, not copied ones
npm run foundry -- login claude
systemctl --user enable --now waystation
```

`login codex` opens a browser page on the server. From another computer, connect with
`ssh -L 1455:127.0.0.1:1455 <laptop>` first, then open the address it prints there.

## 3. Reach it from anywhere

No port is opened on your router. With Tailscale on your other computer, run this and leave it open:

```sh
ssh -L 4318:127.0.0.1:4318 <laptop>
```

On the laptop, `node daemon/foundry/deploy/address.mjs` prints the address to open in your browser. It contains the access token,
so do not share it. In the **Foundry** tab, add your repos, connect your phone and press **Start Foundry**. From then on it starts by
itself after a crash or a reboot, until you press **Stop Foundry**. Your phone needs only Telegram.

Repos must be on the laptop or on GitHub. For GitHub, use the App you already have: **Add repo → On GitHub → I already
have a GitHub App**, with a new key from its settings page. The button that creates an App needs a browser on the laptop itself.

To allow SSH only through Tailscale, first check that the `ssh` above works over Tailscale, then run
`sudo ufw allow in on tailscale0 && sudo ufw delete allow OpenSSH`.

## 4. Know when it goes silent

A machine that is off cannot tell you so. Create a check at a service such as healthchecks.io that expects a call every 5 minutes, and
put its address in `~/.foundry/config.yml`. Foundry calls it and sends nothing else; the service warns you when the calls stop.

```yaml
upkeep:
  heartbeatUrl: https://…
  backupDir: /mnt/usb/foundry     # optional: another disk survives a broken laptop
```

## Bring back a backup

Backups hold tickets, history and settings, but no logins. Stop Foundry, then copy `foundry.db` and `config.yml` from the newest
`~/.foundry/backups/foundry-…` folder to `~/.foundry`, delete `foundry.db-wal` and `foundry.db-shm` there, and start it again.

## If something is off

```sh
journalctl --user -u waystation -n 50
tail -n 50 ~/.foundry/dispatcher.log
```
