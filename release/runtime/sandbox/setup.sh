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
packages+=(python3-pip python3-venv nodejs npm)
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
echo "正在核验 Ubuntu 签名索引"
apt-get "${opts[@]}" -q update >"$base/setup.log" 2>&1 || { tail -6 setup.log; exit 2; }
echo "正在下载工具包"
apt-get "${opts[@]}" --no-install-recommends --download-only -y install "${packages[@]}" >>"$base/setup.log" 2>&1 || { tail -5 setup.log; exit 3; }
img=$(mktemp -d "$base/images/image.XXXXXXXX")
empty=$(mktemp -d "$base/list-cache.XXXXXXXX")
mkdir "$empty/partial"
trap 'rmdir "$empty/partial" "$empty" 2>/dev/null || true' EXIT
apt-get "${opts[@]}" -o Dir::Cache::archives="$empty" --no-install-recommends --print-uris -y install "${packages[@]}" | awk '/^\x27https:/{print $2}' > "$img.list"
test -s "$img.list"
echo "正在生成独立只读根文件系统"
while read -r deb; do
  [[ "$deb" != */* && -f "$base/archives/$deb" ]] || { echo "archive mismatch"; exit 4; }
  dpkg-deb --extract "$base/archives/$deb" "$img" 2>>setup.log || { tail -4 setup.log; exit 5; }
done < "$img.list"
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
echo "image-ready"
du -sh "$img" | cut -f1
