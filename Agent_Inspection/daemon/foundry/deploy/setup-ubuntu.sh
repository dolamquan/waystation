#!/usr/bin/env bash
# Prepares an Ubuntu 24.04 machine to run Foundry around the clock. Safe to run again.
# Run it as your normal user, from inside the Waystation folder: bash daemon/foundry/deploy/setup-ubuntu.sh
set -euo pipefail

folder="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
step() { printf '\n== %s\n' "$1"; }
fail() { printf 'Error: %s\n' "$1" >&2; exit 1; }

[ "$(id -u)" -ne 0 ] || fail 'run this as your normal user, not as root. It asks for your password when needed.'
. /etc/os-release
[ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = 24.04 ] || fail 'this script is written for Ubuntu 24.04.'
case "$folder" in *' '*) fail 'move Waystation to a folder without spaces first.' ;; esac

step 'Basics, firewall and automatic security updates'
sudo apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl git gnupg build-essential python3 openssh-server ufw unattended-upgrades
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' | sudo tee /etc/apt/apt.conf.d/20auto-upgrades >/dev/null
# SSH is allowed before the firewall goes up, so a remote session is not cut off.
sudo ufw allow OpenSSH
sudo ufw --force enable

step 'Docker, Node 22 and Tailscale, each from its official source'
sudo install -m 0755 -d /etc/apt/keyrings /usr/share/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
printf 'Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSuites: noble\nComponents: stable\nArchitectures: %s\nSigned-By: /etc/apt/keyrings/docker.asc\n' "$(dpkg --print-architecture)" | sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null
sudo curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg
sudo curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list
sudo chmod a+r /usr/share/keyrings/tailscale-archive-keyring.gpg /etc/apt/sources.list.d/tailscale.list
script="$(mktemp)"
curl -fsSL https://deb.nodesource.com/setup_22.x -o "$script"
sudo -E bash "$script"
rm -f "$script"
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin nodejs tailscale
# Foundry starts containers. Whoever may do that can take over this machine, so use this account only for Foundry.
sudo usermod -aG docker "$USER"

step 'Stay awake, also with the lid closed'
sudo install -m 0755 -d /etc/systemd/logind.conf.d
printf '[Login]\nHandleLidSwitch=ignore\nHandleLidSwitchExternalPower=ignore\nHandleLidSwitchDocked=ignore\nIdleAction=ignore\n' | sudo tee /etc/systemd/logind.conf.d/foundry.conf >/dev/null
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target

step 'Waystation'
cd "$folder"
# Follows the lock file, but unlike "npm ci" it accepts one that leaves out an optional package.
npm install --no-save --no-fund --no-audit
npm run build
mkdir -p "$HOME/.config/systemd/user"
sed "s|@FOLDER@|$folder|" daemon/foundry/deploy/waystation.service > "$HOME/.config/systemd/user/waystation.service"
# Without this, everything would stop when you log out, and start only when you log in.
sudo loginctl enable-linger "$USER"

cat <<'NEXT'

Ready. What is left needs you (docs/foundry-server.md explains each step):
  1. sudo tailscale up
  2. sudo reboot            (applies the lid setting and your access to Docker)
  3. npm run foundry -- init, then: images, login codex, login claude
  4. systemctl --user enable --now waystation
NEXT
