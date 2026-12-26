#!/bin/bash
# Test-only image, never follows the user's installed Relay image or profiles.
set -euo pipefail
export PATH=/usr/bin:/bin LC_ALL=C SYSTEMD_COLORS=0
[[ "$1" =~ ^[a-f0-9-]{36}$ && "$2" =~ ^[0-9]{1,6}$ ]]
unit="relay-qa-cli-$1"
if [[ "$3" == stop ]]; then exec systemctl --user stop "$unit.service"; fi
[[ "$#" == 15 && "$3" == run && "$4" =~ ^[24]$ && "$5" == 0 ]]
[[ "$6" =~ ^[0-9]{1,9}$ && "$6" -le 134217728 && "$7" =~ ^[1-9][0-9]{0,2}$ && "$7" -le 400 ]]
[[ "$8" == default && ( "$9" == current || "$9" == image.qa01774 ) ]]
[[ "${10}" == 0 && "${11}" == 0 && "${12}" =~ ^[01]$ && "${13}" == 0 && "${14}" == 0 ]]
tools="${15}"
[[ "$tools" == /mnt/*/tools ]]
bridge="$(readlink -e "$(dirname "$0")/../../release/runtime/sandbox")"
seconds=$2
if ((seconds==0 || seconds>3600)); then seconds=3600; fi
mask=()
if [[ -d /usr/lib/wsl ]]; then mask=(--tmpfs /usr/lib/wsl --remount-ro /usr/lib/wsl); fi
cd /
exec systemd-run --user --pipe --wait --collect --unit="$unit" \
 -p RuntimeMaxSec="$seconds" -p MemoryMax="$4G" -p MemorySwapMax=0 -p CPUQuota="$7%" -p TasksMax=256 \
 -p LimitNOFILE=1024 -p LimitCORE=0 -p KillMode=control-group -p TimeoutStopSec=3s -p OOMPolicy=kill \
 /usr/bin/bwrap --unshare-user --unshare-all --new-session --die-with-parent --disable-userns --cap-drop ALL \
 --ro-bind /usr/bin /usr/bin --ro-bind /usr/lib /usr/lib --ro-bind /usr/lib64 /usr/lib64 "${mask[@]}" \
 --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/bin /bin \
 --ro-bind "$tools/bin/codex" /usr/local/bin/codex \
 --ro-bind "$tools/bin/codex-code-mode-host" /usr/local/bin/codex-code-mode-host \
 --ro-bind "$tools/bin/node" /usr/local/bin/node \
 --ro-bind "$tools/codex-package.json" /usr/local/codex-package.json \
 --ro-bind "$tools/codex-path/rg" /usr/local/codex-path/rg \
 --ro-bind "$tools/codex-resources/bwrap" /usr/local/codex-resources/bwrap \
 --symlink /usr/local/codex-path/rg /usr/local/bin/rg \
 --symlink /dev/null /etc/relay-packages --dir /home --proc /proc --dev /dev \
 --size 268435456 --tmpfs /work --size 536870912 --tmpfs /tmp \
 --ro-bind "$bridge/bridge.py" /tmp/bridge.py --ro-bind "$bridge/client.py" /tmp/client.py \
 --ro-bind "$bridge/command.py" /tmp/command.py --ro-bind "$bridge/registry.py" /tmp/registry.py \
 --remount-ro / --chdir /work --hostname worker --clearenv \
 --setenv PATH /usr/local/bin:/usr/bin:/bin --setenv HOME /tmp --setenv LC_ALL C --setenv PYTHONUTF8 1 \
 --setenv RELAY_IMAGE_NAME default --setenv RELAY_IMAGE_REVISION image.qa01774 \
 --setenv RELAY_CPU_PERCENT "$7" --setenv RELAY_DISK_MIB 0 --setenv RELAY_DISK_MODE tmpfs \
 --setenv RELAY_WORKSPACE_CLI "${12}" --setenv RELAY_PACKAGES 0 --setenv RELAY_PRIVATE_LOOPBACK 0 \
 --setenv RELAY_MEMORY_GIB "$4" --setenv PYTHONDONTWRITEBYTECODE 1 --setenv GIT_CONFIG_NOSYSTEM 1 \
 /usr/bin/python3 -I -B /tmp/bridge.py
