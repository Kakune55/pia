#!/bin/sh
# Also embedded in the launcher, before any switch to the service account.
set -eu
die() { echo "pia: $*" >&2; exit 1; }
fetch() { curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 180 --retry 2 "$@"; }
base=https://github.com/kakune55/pia/releases
action=${1:-install}
case "$action" in
  install) [ "$#" = 0 ] || die '请直接运行安装脚本。' ;;
  update)
    [ "$#" -le 2 ] || die '用法：pia update [--check | vX.Y.Z]'
    [ "$(id -u)" = "$installer_uid" ] || die '请使用安装账户更新系统安装（sudo -H pia update）。'
    [ "$HOME" = "$(getent passwd "$installer_uid" | cut -d: -f6)" ] || die 'HOME 与安装账户不符。'
    [ "$scope" != user ] || [ "$HOME" = "$install_home" ] || die 'HOME 与安装账户不符。'
    ;;
  *) die '未知安装方式。' ;;
esac
version=${2:-}
case "$version" in
  ''|--check) version=$(fetch "$base/latest/download/VERSION") || die '无法获取最新稳定版。' ;;
esac
case "$version" in *[!v0-9.]*) die '版本号无效。';; esac
echo "$version" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || die '版本格式应为 vX.Y.Z。'
if [ "$action" = update ]; then
  echo "当前：$installed_version · 目标：$version"
  [ "${2:-}" != --check ] || exit 0
  case "$version" in
    v0.0.*|v0.1.*)
      if [ -e "$install_home/.pia/state/layout-v2" ] || [ -e "$install_home/.pia/state/migrating" ]; then
        die '旧版无法读取 0.2 数据目录。请先停服，另存当前目录并恢复迁移前的备份。'
      fi ;;
  esac
  [ "$installed_version" != "$version" ] || { echo '已安装该版本。'; exit 0; }
  if [ "$#" = 1 ] && [ "$installed_version" != source ]; then
    newest=$(printf '%s\n' "$installed_version" "$version" | sort -V | tail -1)
    [ "$newest" = "$version" ] || die '当前版本较新，降级请明确指定版本。'
  fi
fi
command -v tar >/dev/null && command -v sha256sum >/dev/null || die '请先安装 tar 和 coreutils。'
root=$HOME/.local/share/pia-releases
mkdir -p "$root"
command -v flock >/dev/null || die '请先安装 util-linux。'
exec 9>"$root/.install.lock"
flock -n 9 || die '已有安装或更新正在运行。'
stage=$(mktemp -d "$root/$version.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cd "$stage"
fetch "$base/download/$version/SHA256SUMS" -o SHA256SUMS
fetch "$base/download/$version/pia.tar.gz" -o pia.tar.gz
grep -Ex '[0-9a-f]{64}  pia.tar.gz' SHA256SUMS | sha256sum -c - || die '安装包校验失败。'
tar xzf pia.tar.gz
[ "$(cat VERSION)" = "$version" ] || die '安装包版本不一致。'
rm pia.tar.gz SHA256SUMS
export PATH="$PATH:$HOME/.bun/bin"
if ! command -v bun >/dev/null; then
  command -v bash >/dev/null || die '自动安装 Bun 需要 bash。'
  if ! command -v unzip >/dev/null; then
    command -v apt-get >/dev/null || die '请先安装 unzip，再重新运行安装脚本。'
    elevate=
    if [ "$(id -u)" != 0 ]; then
      command -v sudo >/dev/null || die '请管理员安装 unzip，再重新运行安装脚本。'
      elevate=sudo
    fi
    echo '安装 Bun 需要 unzip，正在通过 apt-get 安装。'
    $elevate apt-get update </dev/null &&
      $elevate apt-get install -y --no-install-recommends unzip </dev/null &&
      command -v unzip >/dev/null || die '自动安装 unzip 失败，请检查软件源和权限。'
  fi
  fetch https://bun.sh/install -o bun-install.sh
  BUN_INSTALL="$HOME/.bun" bash bun-install.sh bun-v1.5.0 </dev/null
  rm bun-install.sh
fi
bun --no-env-file -e 'if (Bun.semver.order(Bun.version,"1.5.0")<0) process.exit(1)' || die '请先升级 Bun 至 1.5.0 或更高版本。'
if [ "$action" = install ]; then
  # The launcher may already reference this directory if setup is cancelled.
  trap - EXIT
  sh deploy/install.sh </dev/tty
else
  mode=current
  if [ "$scope" = dedicated ]; then
    mode=pia
  else
    bun install --production --frozen-lockfile --ignore-scripts
  fi
  trap - EXIT
  sh deploy/provision.sh "$mode" "$(command -v bun)"
  ctl=systemctl
  if [ "$scope" = user ]; then ctl='systemctl --user'; fi
  echo "已安装 $version，未重启服务。若服务正在运行，确认空闲后执行：$ctl restart pia"
fi
