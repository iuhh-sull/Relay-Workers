#!/bin/bash
set -euo pipefail
base="$HOME/.local/share/relay-workers-v2"
[[ "$1" =~ ^[a-f0-9-]{36}$ && "$2" =~ ^[0-9]{1,6}$ && "$2" -le 604830 ]]
unit="relay-workers-v2-$1"
if [[ "${3:-}" == stop ]]; then exec systemctl --user stop "$unit.service"; fi
memory=2
loopback=0
disk_bytes=0
if [[ "${3:-}" == check ]]; then
 img=$(readlink -e "$4")
else
 if [[ "${3:-}" == run ]]; then
  [[ ( "$#" == 5 || "$#" == 6 ) && "$4" =~ ^(2|4|8)$ && "$5" =~ ^[01]$ ]]
  if [[ "$#" == 6 ]]; then
   [[ "$6" =~ ^[1-9][0-9]{0,10}$ && "$6" -le 68786585600 ]]
   disk_bytes="$6"
  fi
  memory="$4"
  loopback="$5"
 elif [[ "$#" != 2 ]]; then
  exit 2
 fi
 img=$(readlink -e "$base/current")
fi
[[ "$(dirname "$img")" == "$base/images" && "$(basename "$img")" =~ ^image\.[A-Za-z0-9_-]+$ ]]
agent="$(dirname "$(readlink -f "$0")")/bridge.py"
cd /
limit="$2"
if [[ "$limit" == "0" ]]; then limit=infinity; fi
if [[ "$memory" == 2 ]]; then tasks=128; files=512; else tasks=512; files=4096; fi
export LC_ALL=C SYSTEMD_COLORS=0
work=(--size "$((memory * 268435456))" --tmpfs /work)
if ((disk_bytes)); then
 # Only an empty, private task directory is mounted. The authorized source
 # and the encrypted Windows task store are never exposed to the client.
 umask 077
 mkdir -p -- "$base/work"
 [[ ! -L "$base/work" && -O "$base/work" ]]
 scratch=$(mktemp -d "$base/work/task.XXXXXXXXXXXX")
 trap 'rm -rf -- "$scratch"' EXIT
 free=$(df -B1 --output=avail "$scratch" | tail -1)
 ((free >= disk_bytes + 536870912)) || { echo "relay-workspace-full" >&2; exit 1; }
 work=(--bind "$scratch" /work)
fi
systemd-run --user --pipe --wait --collect --unit="$unit" \
 -p RuntimeMaxSec="$limit" -p MemoryMax="$((memory * 1024))M" -p MemorySwapMax=0 -p CPUQuota=200% -p TasksMax="$tasks" \
 -p LimitNOFILE="$files" -p LimitCORE=0 -p KillMode=control-group -p TimeoutStopSec=3s -p OOMPolicy=kill \
 /usr/bin/bwrap --unshare-user --unshare-all --new-session --die-with-parent --disable-userns --cap-drop ALL \
 --ro-bind "$img" / --proc /proc --dev /dev \
 "${work[@]}" --size "$((memory * 134217728))" --tmpfs /tmp --ro-bind "$agent" /tmp/bridge.py --ro-bind "$(dirname "$agent")/client.py" /tmp/client.py --ro-bind "$(dirname "$agent")/command.py" /tmp/command.py --chdir /work \
 --hostname worker --clearenv --setenv PATH /usr/local/bin:/usr/bin:/bin --setenv HOME /tmp \
 --setenv LC_ALL C --setenv PYTHONUTF8 1 --setenv OPENBLAS_NUM_THREADS 1 --setenv OMP_NUM_THREADS 2 \
 --setenv RELAY_MEMORY_GIB "$memory" --setenv RELAY_PRIVATE_LOOPBACK "$loopback" \
 --setenv PYTHONDONTWRITEBYTECODE 1 --setenv GIT_CONFIG_NOSYSTEM 1 \
 /usr/bin/python3 -I -B /tmp/bridge.py
