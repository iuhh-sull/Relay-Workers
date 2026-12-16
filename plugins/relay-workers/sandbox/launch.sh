#!/bin/bash
set -euo pipefail
base="$HOME/.local/share/relay-workers-v2"
[[ "$1" =~ ^[a-f0-9-]{36}$ && "$2" =~ ^[0-9]{1,6}$ && "$2" -le 604830 ]]
unit="relay-workers-v2-$1"
if [[ "${3:-}" == stop ]]; then exec systemctl --user stop "$unit.service"; fi
if [[ "${3:-}" == check ]]; then
 img=$(readlink -e "$4")
else
 img=$(readlink -e "$base/current")
fi
[[ "$(dirname "$img")" == "$base/images" && "$(basename "$img")" =~ ^image\.[A-Za-z0-9_-]+$ ]]
agent="$(dirname "$(readlink -f "$0")")/bridge.py"
cd /
limit="$2"
if [[ "$limit" == "0" ]]; then limit=infinity; fi
exec systemd-run --user --quiet --pipe --wait --collect --unit="$unit" \
 -p RuntimeMaxSec="$limit" -p MemoryMax=2048M -p MemorySwapMax=0 -p CPUQuota=200% -p TasksMax=128 \
 -p LimitNOFILE=512 -p LimitCORE=0 -p KillMode=control-group -p TimeoutStopSec=3s \
 /usr/bin/bwrap --unshare-user --unshare-all --new-session --die-with-parent --disable-userns --cap-drop ALL \
 --ro-bind "$img" / --proc /proc --dev /dev \
 --size 536870912 --tmpfs /work --size 268435456 --tmpfs /tmp --ro-bind "$agent" /tmp/bridge.py --ro-bind "$(dirname "$agent")/client.py" /tmp/client.py --ro-bind "$(dirname "$agent")/command.py" /tmp/command.py --chdir /work \
 --hostname worker --clearenv --setenv PATH /usr/local/bin:/usr/bin:/bin --setenv HOME /tmp \
 --setenv LC_ALL C --setenv PYTHONUTF8 1 --setenv OPENBLAS_NUM_THREADS 1 --setenv OMP_NUM_THREADS 2 \
 --setenv PYTHONDONTWRITEBYTECODE 1 --setenv GIT_CONFIG_NOSYSTEM 1 \
 /usr/bin/python3 -I -B /tmp/bridge.py
