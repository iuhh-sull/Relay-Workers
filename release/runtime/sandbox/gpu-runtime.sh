#!/bin/bash
# Sourced by launch.sh. The fixed renderer uses the same read-only WSL
# driver bindings. No host path or driver name comes from a task or its image.
relay_gpu_runtime() {
 local img="$1" mode="$2" minimum="${3:-0}" item target name folder
 local wsl=/usr/lib/wsl dxg=/dev/dxg
 local -a bindings=()
 local cuda=0
 gpu_runtime_flags=()
 gpu_driver_binds=()
 [[ "$minimum" =~ ^(0|[1-9][0-9]{0,6})$ && "$minimum" -le 1048576 ]] || return 2
 case "$mode" in
  off|cpu) return 0 ;;
  auto) ;;
  *) return 2 ;;
 esac
 gpu_runtime_flags=(--setenv RELAY_GPU_REASON driver)
 [[ -c "$dxg" && ! -L "$dxg" && -r "$dxg" && -w "$dxg" ]] || return 0
 [[ -d "$wsl/lib" && "$(/usr/bin/readlink -e "$wsl/lib")" == "$wsl/lib" ]] || return 0
 for folder in lib drivers; do
  if [[ ! -d "$img/usr/lib/wsl/$folder" || "$(/usr/bin/readlink -e "$img/usr/lib/wsl/$folder")" != "$img/usr/lib/wsl/$folder" ]]; then
   gpu_runtime_flags=(--setenv RELAY_GPU_REASON image)
   return 0
  fi
 done
 bindings=(--dev-bind "$dxg" "$dxg" --size 1048576 --tmpfs "$wsl/lib")
 # WSL projects CUDA stubs, DXCore, D3D12 and nvidia-smi here. Resolve
 # aliases before binding and refuse links outside their driver tree.
 for item in "$wsl/lib/"*; do
  name=${item##*/}
  [[ "$name" == nvidia-smi || "$name" =~ ^lib(cuda|d3d12(core)?|dxcore|nv[a-zA-Z0-9_-]+)\.so(\.[0-9]+)*$ ]] || continue
  target=$(/usr/bin/readlink -e "$item") || continue
  [[ -f "$target" && -r "$target" ]] || continue
  [[ "${target%/*}" == "$wsl/lib" || ( "${target%/*/*}" == "$wsl/drivers" && "${target%/*}" =~ /nv[a-zA-Z0-9_-]+\.inf_amd64_[a-fA-F0-9]+$ ) ]] || continue
  [[ "${target##*/}" == nvidia-smi || "${target##*/}" =~ ^lib(cuda|d3d12(core)?|dxcore|nv[a-zA-Z0-9_-]+)\.so(\.[0-9]+)*$ ]] || continue
  bindings+=(--ro-bind "$target" "$item")
  if [[ "$name" == libcuda.so.1 ]]; then cuda=1; fi
 done
 ((cuda)) || return 0
 bindings+=(--remount-ro "$wsl/lib" --size 1048576 --tmpfs "$wsl/drivers")
 # libcuda and OptiX dynamically load additional NVIDIA libraries using
 # the Windows driver's original directory name. Exclude DLLs and other vendors.
 if [[ "$(/usr/bin/readlink -e "$wsl/drivers")" == "$wsl/drivers" ]]; then
  for folder in "$wsl/drivers/"nv*.inf_amd64_*; do
   [[ -d "$folder" && ! -L "$folder" && "${folder##*/}" =~ ^nv[a-zA-Z0-9_-]+\.inf_amd64_[a-fA-F0-9]+$ ]] || continue
   for item in "$folder"/lib*.so*; do
    [[ "${item##*/}" =~ ^lib(cuda|nv[a-zA-Z0-9_-]+)\.so(\.[0-9]+)*$ ]] || continue
    target=$(/usr/bin/readlink -e "$item") || continue
    [[ "${target%/*}" == "$folder" && -f "$target" && -r "$target" &&
       "${target##*/}" =~ ^lib(cuda|nv[a-zA-Z0-9_-]+)\.so(\.[0-9]+)*$ ]] || continue
    bindings+=(--ro-bind "$target" "$item")
   done
  done
 fi
 bindings+=(--remount-ro "$wsl/drivers")
 # Only a subsequent cuInit in the command sandbox can report 'ready'.
 gpu_driver_binds=("${bindings[@]}")
 gpu_runtime_flags=("${bindings[@]}" --setenv RELAY_GPU_REASON candidate --setenv RELAY_GPU_MIN_MIB "$minimum")
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
 set -euo pipefail
 [[ $# == 1 ]]
 relay_gpu_runtime "$1" auto
 if ((${#gpu_driver_binds[@]})); then printf '%s\0' "${gpu_driver_binds[@]}"; fi
fi
