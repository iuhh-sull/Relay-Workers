#!/bin/bash
set -euo pipefail
umask 022
test "$(id -u)" != 0 || { echo '请以普通 WSL 用户运行'; exit 2; }
. /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_CODENAME" =~ ^[a-z]+$ && "$(dpkg --print-architecture)" == amd64 ]] || { echo "当前后端支持 Ubuntu amd64"; exit 2; }
for exe in bwrap systemd-run systemctl apt-get apt-cache dpkg-deb python3 flock; do
 command -v "$exe" >/dev/null || { echo "缺少 WSL 工具 $exe"; exit 2; }
done
/usr/bin/python3 -I -B -c 'import sys; sys.exit(sys.version_info < (3, 11))' || { echo '需要 Python 3.11 或更高版本'; exit 2; }
systemctl --user show --property=Version --value >/dev/null || { echo '请检查 WSL systemd 用户服务'; exit 2; }
scripts="$(dirname "$(readlink -e "$0")")"
cd "$HOME"
base="$HOME/.local/share/relay-workers-v2"
mkdir -p "$base"/{archives/partial,lists/partial,images}
chmod 700 "$base"
cd "$base"
exec 9>"$base/.components-lock"
flock -n 9 || { echo '已有镜像构建或回退正在执行'; exit 2; }
cat > sources.list <<EOF
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://archive.ubuntu.com/ubuntu $VERSION_CODENAME main universe
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://archive.ubuntu.com/ubuntu $VERSION_CODENAME-updates main universe
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://security.ubuntu.com/ubuntu $VERSION_CODENAME-security main universe
EOF
opts=(-o Dir::Etc::SourceList="$base/sources.list" -o Dir::Etc::SourceParts=- -o Dir::State::lists="$base/lists" -o Dir::State::status=/dev/null -o Dir::Cache::archives="$base/archives" -o APT::Get::List-Cleanup=false -o APT::Update::Error-Mode=any -o Acquire::Languages=none -o Acquire::Retries=1 -o Acquire::https::Timeout=22 -o Dir::Cache::pkgcache="" -o Dir::Cache::srcpkgcache="" -o Debug::NoLocking=1)
packages=(libseccomp2 bash coreutils python3 python3-pytest python3-pil git ripgrep file findutils sed grep gawk diffutils patch tar gzip xz-utils unzip zip make gcc g++ cmake libc6-dev python3-numpy python3-scipy python3-sympy)
packages+=(ca-certificates python3-pip python3-venv nodejs npm)
for group in "$@"; do
 case "$group" in
 base) ;;
 extended) packages+=(ffmpeg imagemagick python3-pandas python3-matplotlib python3-openpyxl python3-opencv poppler-utils tesseract-ocr tesseract-ocr-eng fonts-dejavu-core blender);;
 data) packages+=(python3-pandas python3-matplotlib python3-openpyxl python3-ipykernel jupyter-core);;
 media) packages+=(ffmpeg imagemagick python3-opencv);;
 graphics) packages+=(blender fonts-dejavu-core);;
 docs) packages+=(poppler-utils tesseract-ocr tesseract-ocr-eng fonts-noto-cjk pandoc libreoffice-writer);;
 dev) packages+=(rustc cargo default-jdk-headless);;
 *) echo "unknown profile"; exit 2;;
 esac
done
opts+=(-o Acquire::https::AllowRedirect=false)
echo "正在核验 Ubuntu 签名索引"
# Diagnostics may include private proxy addresses or credentials. Only
# report the failed stage, and leave an existing installation untouched.
apt-get "${opts[@]}" -q update >/dev/null 2>&1 || {
  echo '签名索引更新失败。请核对所选 WSL 的直连或代理连接、系统时间和 Ubuntu 软件源后重试。' >&2
  exit 2
}
echo "正在下载工具包"
apt-get "${opts[@]}" --no-install-recommends --download-only -y install "${packages[@]}" >/dev/null 2>&1 || {
  echo '工具包下载未完成。请检查所选 WSL 的网络和可用空间，连接恢复后重试。' >&2
  exit 3
}
img=
img_id=
empty=
empty_id=
cleanup_build() {
  if [[ -n "$empty_id" && -d "$empty" && ! -L "$empty" &&
        "$(stat -c '%d:%i' -- "$empty")" == "$empty_id" ]]; then
    rm -rf --one-file-system -- "$empty" || echo '工具包临时清单未能清理。' >&2
  fi
  # The installer can register or activate an image before its output
  # reaches the caller. Never discard a referenced or replaced directory.
  if [[ -n "$img_id" && -d "$img" && ! -L "$img" &&
        "$(stat -c '%d:%i' -- "$img")" == "$img_id" &&
        ! -L "$base/profiles/default/revisions/${img##*/}" &&
        ! "$base/current" -ef "$img" && ! "$base/previous" -ef "$img" ]]; then
    rm -rf --one-file-system -- "$img" || echo '未启用的临时镜像未能清理。' >&2
  fi
}
trap cleanup_build EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
empty=$(mktemp -d "$base/list-cache.XXXXXXXX")
empty_id=$(stat -c '%d:%i' -- "$empty")
mkdir "$empty/partial"
package_names() {
  while read -r uri archive rest; do
    if [[ "$uri" == "'https:"* ]]; then printf '%s\n' "$archive"; fi
  done
}
if ! apt-get "${opts[@]}" -o Dir::Cache::archives="$empty" --no-install-recommends --print-uris -y install "${packages[@]}" 2>/dev/null | package_names > "$empty/packages.list" || [[ ! -s "$empty/packages.list" ]]; then
  echo '未取得工具包清单。请核对 Ubuntu 软件源后重试安装。' >&2
  exit 4
fi
echo "正在生成独立只读根文件系统"
img=$(mktemp -d "$base/images/image.XXXXXXXX")
img_id=$(stat -c '%d:%i' -- "$img")
while read -r deb; do
  [[ "$deb" != */* && -f "$base/archives/$deb" ]] || { echo "archive mismatch"; exit 4; }
  dpkg-deb --extract "$base/archives/$deb" "$img" 2>/dev/null || { echo '工具包解压失败。请核对下载缓存和可用空间。' >&2; exit 5; }
done < "$empty/packages.list"
mkdir -p "$img"/{tmp,run,dev,proc,work,etc,usr/local/bin,usr/lib/wsl/lib,usr/lib/wsl/drivers}
for name in bin sbin lib lib64; do if [[ ! -e "$img/$name" && ! -L "$img/$name" ]]; then ln -s "usr/$name" "$img/$name"; fi; done
ln -sfn bash "$img/usr/bin/sh"
ln -sfn python3 "$img/usr/bin/python"
for lib in blas lapack; do
 d="$img/usr/lib/x86_64-linux-gnu"
 if [ -e "$d/$lib/lib$lib.so.3" ]; then ln -sfn "$lib/lib$lib.so.3" "$d/lib$lib.so.3"; fi
done
printf 'worker:x:1000:1000:worker:/tmp:/bin/bash\n' > "$img/etc/passwd"
printf 'worker:x:1000:\n' > "$img/etc/group"
printf 'localhost\n' > "$img/etc/hostname"
printf '127.0.0.1 localhost\n' > "$img/etc/hosts"
printf '%s\n' "${packages[@]}" > "$img/etc/relay-packages"
test -x "$img/usr/bin/bash"
if [[ -e "$d/openblas-pthread/libopenblas.so.0" ]]; then ln -sfn openblas-pthread/libopenblas.so.0 "$d/libopenblas.so.0"; fi
if [[ -f "$img/usr/bin/magick" ]]; then ln -sfn magick "$img/usr/bin/convert"; fi
if [[ -f "$img/usr/bin/convert-im7.q16" ]]; then ln -sfn convert-im7.q16 "$img/usr/bin/convert"; fi
/usr/bin/python3 -I -B "$scripts/install-cli.py" "$img"
img_id=
echo "image-ready"
du -sh "$img" | cut -f1
