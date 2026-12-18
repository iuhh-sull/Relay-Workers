#!/bin/bash
set -euo pipefail
# Resolve the unit's cgroup *after* systemd moved this process into it.
# Never expose a hierarchy, another service, the root group or a writable
# accounting file. Fall back to in-namespace sampling on older WSL kernels.
# Keep the script in this file. systemd expands dollar expressions in
# ExecStart arguments before launching the shell on a number of releases.
if [[ "${1-}" == --inside-unit ]]; then
 [[ "$#" -ge 9 && "$2" =~ ^relay-workers-v2-[a-f0-9-]{36}$ && "$4" == /usr/bin/bwrap ]]
 unit="$2"
 shift 2
 stats=()
 # Older read-only roots may not have a /run mount point.
 if [[ -r /proc/self/cgroup && ! -L "$1/run" && -d "$1/run" ]]; then
  while IFS=: read -r id controllers group; do
   [[ "$id" == 0 && -z "$controllers" && "$group" == /*/"$unit.service" ]] || continue
   [[ "$group" != */../* && "$group" != *//* ]] || continue
   for item in memory.current memory.max cpu.stat memory.events; do
    file="/sys/fs/cgroup/$group/$item"
    if [[ -f "$file" && -r "$file" && ! -L "$file" ]]; then
     stats+=(--ro-bind "$file" "/run/relay-stats/$item")
    fi
   done
   break
  done </proc/self/cgroup
 fi
 if ((${#stats[@]})); then stats=(--size 65536 --tmpfs /run --dir /run/relay-stats "${stats[@]}" --remount-ro /run); fi
 shift
 exec "${@:1:$#-4}" "${stats[@]}" "${@: -4}"
fi
base="$HOME/.local/share/relay-workers-v2"
[[ "$1" =~ ^[a-f0-9-]{36}$ && "$2" =~ ^[0-9]{1,6}$ && "$2" -le 604830 ]]
unit="relay-workers-v2-$1"
if [[ "${3:-}" == stop ]]; then exec systemctl --user stop "$unit.service"; fi
memory=2
loopback=0
disk_bytes=0
disk_mib=0
cpu=200
gpu_access=0
workspace_cli=0
packages=0
vram=0
name=default
revision=current
if [[ "${3:-}" == check ]]; then
 [[ "$#" == 4 ]]
 img=$(readlink -e "$4")
else
 if [[ "${3:-}" == run ]]; then
  [[ "$#" -ge 5 && "$#" -le 14 ]]
  memory="$4"
  loopback="$5"
  disk_bytes="${6-0}"
  cpu="${7-200}"
  name="${8-default}"
  revision="${9:-current}"
  disk_mib="${10-0}"
  gpu_access="${11-0}"
  workspace_cli="${12-0}"
  packages="${13-0}"
  vram="${14-0}"
  [[ "$gpu_access" =~ ^[01]$ && "$workspace_cli" =~ ^[01]$ && "$packages" =~ ^[01]$ ]]
  [[ "$vram" =~ ^(0|[1-9][0-9]{0,6})$ && "$vram" -le 1048576 ]]
  [[ "$memory" =~ ^[1-9][0-9]{0,2}$ && "$memory" -ge 2 && "$memory" -le 256 && "$loopback" =~ ^[01]$ ]]
  [[ "$cpu" =~ ^(0|[1-9][0-9]{0,4})$ && "$cpu" -le 65536 ]]
  [[ "$disk_bytes" =~ ^(0|[1-9][0-9]{0,10})$ && "$disk_bytes" -le 68786585600 ]]
  [[ "$disk_mib" =~ ^(0|[1-9][0-9]{0,6})$ && ( "$disk_mib" == 0 || ( "$disk_mib" -ge 128 && "$disk_mib" -le 1048576 ) ) ]]
  [[ "$name" =~ ^[a-z][a-z0-9_-]{0,31}$ ]]
  [[ "$revision" == current || "$revision" =~ ^image\.[A-Za-z0-9_-]{1,64}$ ]]
 elif [[ "$#" != 2 ]]; then
  exit 2
 fi
 profile="$base/profiles/$name"
 [[ ! -L "$base/profiles" && ! -L "$profile" ]]
 link="$profile/current"
 if [[ "$name" == default ]]; then link="$base/current"; fi
 [[ -L "$link" ]]
 img=$(readlink -e "$link")
 if [[ "$revision" != current && "$img" != "$base/images/$revision" ]]; then
  archive="$profile/revisions/$revision"
  [[ ! -L "$profile/revisions" && -L "$archive" ]]
  img=$(readlink -e "$archive")
  [[ "$img" == "$base/images/$revision" ]]
 fi
fi
revision=$(basename "$img")
[[ -d "$img" && "$(dirname "$img")" == "$base/images" && "$revision" =~ ^image\.[A-Za-z0-9_-]{1,64}$ ]]
registry_only=0
if [[ "$packages" == 1 && "$loopback" == 0 ]]; then
 # On ABI 3 only the optional download service can fall back to offline.
 # A separately requested local TCP test still requires its own check.
 registry_only=1
 loopback=1
fi
launcher="$(readlink -e "$0")"
agent="$(dirname "$launcher")/bridge.py"
gpu_runtime_flags=()
if [[ "$gpu_access" == 1 ]]; then
 source "$(dirname "$agent")/gpu-runtime.sh"
 relay_gpu_runtime "$img" auto "$vram"
fi
cd /
limit="$2"
if [[ "$limit" == "0" ]]; then limit=infinity; fi
if [[ "$memory" == 2 ]]; then tasks=128; files=512; else tasks=512; files=4096; fi
quota=()
if ((cpu)); then quota=(-p "CPUQuota=$cpu%"); fi
export LC_ALL=C SYSTEMD_COLORS=0
size=$((memory * 268435456))
if ((disk_bytes || disk_mib * 1048576 > size)); then
 # Large copies run on a private WSL filesystem. Reserve is an admission
 # check, not a filesystem quota. No Windows folder is mounted here.
 umask 077
 mkdir -p -- "$base/work"
 [[ ! -L "$base/work" && -O "$base/work" ]]
 scratch=$(mktemp -d "$base/work/task.XXXXXXXXXXXX")
 trap 'rm -rf -- "$scratch"' EXIT
 free=$(df -B1 --output=avail "$scratch" | tail -1)
 required=$((disk_mib * 1048576))
 if ((disk_bytes > required)); then required="$disk_bytes"; fi
 ((free >= required + 536870912)) || { echo "relay-workspace-full" >&2; exit 1; }
 work=(--bind "$scratch" /work)
 disk_mode=disk
else
 if ((disk_mib)); then size=$((disk_mib * 1048576)); fi
 work=(--size "$size" --tmpfs /work)
 disk_mode=tmpfs
fi
systemd-run --user --pipe --wait --collect --unit="$unit" \
 -p RuntimeMaxSec="$limit" -p MemoryMax="$((memory * 1024))M" -p MemorySwapMax=0 "${quota[@]}" -p TasksMax="$tasks" \
 -p LimitNOFILE="$files" -p LimitCORE=0 -p KillMode=control-group -p TimeoutStopSec=3s -p OOMPolicy=kill \
 /bin/bash --noprofile --norc -p "$launcher" --inside-unit "$unit" "$img" \
 /usr/bin/bwrap --unshare-user --unshare-all --new-session --die-with-parent --disable-userns --cap-drop ALL \
 --ro-bind "$img" / --proc /proc --dev /dev \
 "${work[@]}" --size "$((memory * 134217728))" --tmpfs /tmp --ro-bind "$agent" /tmp/bridge.py --ro-bind "$(dirname "$agent")/registry.py" /tmp/registry.py --ro-bind "$(dirname "$agent")/client.py" /tmp/client.py --ro-bind "$(dirname "$agent")/command.py" /tmp/command.py --chdir /work \
 --hostname worker --clearenv --setenv PATH /usr/local/bin:/usr/bin:/bin --setenv HOME /tmp \
 --setenv LC_ALL C --setenv PYTHONUTF8 1 --setenv OPENBLAS_NUM_THREADS 1 --setenv OMP_NUM_THREADS 2 \
 --setenv SYCL_CONFIG_FILE_NAME /dev/null --setenv RELAY_IMAGE_NAME "$name" --setenv RELAY_IMAGE_REVISION "$revision" \
 --setenv RELAY_CPU_PERCENT "$cpu" --setenv RELAY_DISK_MIB "$disk_mib" --setenv RELAY_DISK_MODE "$disk_mode" \
 "${gpu_runtime_flags[@]}" --setenv RELAY_WORKSPACE_CLI "$workspace_cli" --setenv RELAY_PACKAGES "$packages" \
 --setenv RELAY_MEMORY_GIB "$memory" --setenv RELAY_PRIVATE_LOOPBACK "$loopback" --setenv RELAY_REGISTRY_ONLY "$registry_only" \
 --setenv PYTHONDONTWRITEBYTECODE 1 --setenv GIT_CONFIG_NOSYSTEM 1 \
 /usr/bin/python3 -I -B /tmp/bridge.py
