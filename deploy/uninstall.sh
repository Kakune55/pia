# Embedded in the managed launcher. Paths come from installation, never CLI arguments.
set -eu
die() { echo "$*" >&2; exit 1; }
[ "$#" = 1 ] && [ -t 0 ] && [ -t 1 ] || die '请在交互终端运行 pia uninstall，不接受参数。'
if [ "$scope" != user ] && [ "$(id -u)" != 0 ]; then
  command -v sudo >/dev/null || die '卸载系统服务需要 sudo 权限。'
  exec sudo -H -- "$bin" uninstall
fi
[ "$(id -u)" = "$installer_uid" ] || die '请使用安装账户卸载。'
[ "${PIA_HOME:-$data}" = "$data" ] || die '自定义 PIA_HOME 与安装目录不符，已终止。'
ctl() {
  if [ "$scope" = user ]; then systemctl --user "$@"; else systemctl "$@"; fi
}
check_install() {
  for file in "$bin" "$unit"; do
    [ -f "$file" ] && [ ! -L "$file" ] && grep -Fxq '# Managed by pia deploy/install.sh' "$file" && grep -Fxq "# pia-scope=$scope" "$file" || die "拒绝移除非本次安装管理的文件：$file"
  done
  [ "$(ctl show -p FragmentPath --value pia.service)" = "$unit" ] || die '当前服务与安装路径不符。'
  if [ "$scope" = dedicated ]; then
    [ "$(id -u pia)" = "$service_uid" ] && [ "$service_uid" != 0 ] || die '专用账户已经变化。'
  fi
}
check_tree() {
  [ ! -e "$1" ] || [ -d "$1" ] || die "拒绝清理非目录：$1"
  [ ! -L "$1" ] && [ "$(realpath -m "$1")" = "$1" ] || die "拒绝清理符号链接：$1"
  awk -v p="$1" '$5==p || index($5,p"/")==1 {exit 1}' /proc/self/mountinfo || die "请先检查并卸载目录内挂载点：$1"
}
as_owner() {
  if [ "$scope" = dedicated ]; then /usr/sbin/runuser -u pia -- "$@"; else "$@"; fi
}
check_install
# The UI always runs as the target user. Never load the dedicated account's code as root.
choice=0
"$bin" --confirm-uninstall "$data" || choice=$?
case "$choice" in
  0) exit 0 ;;
  20) ;;
  21)
    case "$app/" in "$data/"*) die '源码位于数据目录内，拒绝清理。';; esac
    check_tree "$data" ;;
  *) die '未完成确认，已终止。' ;;
esac
check_install
if [ "$scope" = dedicated ]; then check_tree /home/pia/.local/share/pia; fi
ctl disable --now pia.service || die '停止服务失败，未删除文件。'
case "$(ctl show -p ActiveState --value pia.service)" in inactive|failed) ;; *) die '未能确认服务已经停止。';; esac
if [ "$choice" = 21 ]; then
  for sock in "$data/run/admin.sock" "$data/qq/run/admin.sock" "$data/wechat/run/admin.sock"; do
    [ ! -S "$sock" ] || die '还有渠道套接字，请确认前台实例已退出。'
  done
  check_tree "$data"
  as_owner rm -rf --one-file-system -- "$data"
  echo "已清理 $data"
else
  echo "已保留 $data"
fi
if [ "$scope" = dedicated ]; then
  # Preserve the account identity so a subsequent installation can reuse it.
  if [ "$(readlink /home/pia/.local/bin/bun || true)" = "$app/bun" ]; then
    as_owner rm -- /home/pia/.local/bin/bun
  fi
  as_owner rm -rf --one-file-system -- /home/pia/.local/share/pia
  echo '已保留 pia 系统账户。'
fi
for file in "$bash_file" "$zsh_file" "$fish_file"; do
  if [ -f "$file" ] && [ ! -L "$file" ] &&
    grep -Fxq '# Managed by pia deploy/install.sh' "$file" && grep -Fxq "# pia-scope=$scope" "$file"; then
    rm -- "$file"
  fi
done
rm -- "$unit" "$bin"
ctl daemon-reload
echo 'pia 已卸载。'
