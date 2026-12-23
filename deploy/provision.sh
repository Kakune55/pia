#!/bin/sh
# Called by scripts/install.ts from a trusted checkout. No credentials are passed here.
set -eu
umask 022
die() { echo "$*" >&2; exit 1; }
mode=$1
bun=$2
app=$(pwd -P)
version=source
if [ -f VERSION ]; then
  version=$(cat VERSION)
  case "$version" in *[!v0-9.]*) die '版本号无效。';; esac
  echo "$version" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || die '版本号无效。'
fi
uid=$(id -u)
home=$HOME
scope=system
user_line=
target=multi-user.target
bin=/usr/local/bin/pia
unit=/etc/systemd/system/pia.service
bash_file=/usr/share/bash-completion/completions/pia
zsh_file=/usr/local/share/zsh/site-functions/_pia
fish_file=/usr/share/fish/vendor_completions.d/pia.fish
if [ "$mode" = pia ]; then
  [ "$uid" = 0 ] || die '专用账户安装需要 root 或 sudo。'
  scope=dedicated
  home=/home/pia
  user_line=User=pia
elif [ "$mode" != current ]; then
  die '未知安装方式。'
elif [ "$uid" != 0 ]; then
  scope=user
  target=default.target
  bin=$home/.local/bin/pia
  unit=${XDG_CONFIG_HOME:-$home/.config}/systemd/user/pia.service
  share=${XDG_DATA_HOME:-$home/.local/share}
  bash_file=$share/bash-completion/completions/pia
  zsh_file=$share/zsh/site-functions/_pia
  fish_file=${XDG_CONFIG_HOME:-$home/.config}/fish/completions/pia.fish
fi
case "$home:$app:$bun:$unit:$bash_file:$zsh_file:$fish_file" in *[!a-zA-Z0-9._:/-]*) die '安装路径请仅使用字母、数字、点、下划线和短横线。';; esac
case "$unit:$bash_file" in /*:/*) ;; *) die 'XDG 目录需要使用绝对路径。';; esac
case "$home" in /*) ;; *) die '需要绝对路径 HOME。';; esac
[ -x "$bun" ] || die '未找到 Bun。'
if [ "$scope" != dedicated ]; then
  [ "$(getent passwd "$uid" | cut -d: -f6)" = "$home" ] || die 'HOME 与当前账户不一致。'
fi
ctl() {
  if [ "$scope" = user ]; then systemctl --user "$@"; else systemctl "$@"; fi
}
ctl show-environment >/dev/null || die '无法连接 systemd，请从目标用户的登录会话运行。'
marker='# Managed by pia deploy/install.sh'
for file in "$bin" "$unit" "$bash_file" "$zsh_file" "$fish_file"; do
  [ ! -L "$file" ] || die "拒绝覆盖符号链接 $file"
  if [ -e "$file" ]; then
    [ -f "$file" ] && grep -Fxq "$marker" "$file" || die "拒绝覆盖非 pia 管理的 $file"
    previous=$(sed -n 's/^# pia-scope=//p' "$file")
    [ "${previous:-system}" = "$scope" ] || die '已有其他账户的安装，请先手动迁移。'
  fi
done
fragment=$(ctl show -p FragmentPath --value pia.service) || die '无法检查服务定义。'
[ -z "$fragment" ] || [ "$fragment" = "$unit" ] || die "已存在其他服务 $fragment"
if [ "$scope" = dedicated ]; then
  command -v runuser >/dev/null || die '需要 runuser。'
  # Keep the account identity across uninstall/reinstall and failed dependency installs.
  account=/etc/pia-account.uid
  [ ! -L "$account" ] || die '专用账户记录不能是符号链接。'
  if getent passwd pia >/dev/null; then
    if [ -f "$account" ]; then
      [ "$(cat "$account")" = "$(id -u pia)" ] || die '专用账户已变化。'
    elif [ -f /etc/pia-install.pending ] && [ "$(cat /etc/pia-install.pending)" = "$(id -u pia)" ]; then
      mv /etc/pia-install.pending "$account"
    else
      [ -f "$unit" ] || die '已有同名账户，拒绝接管。'
    fi
    [ "$(id -u pia)" != 0 ] && [ "$(getent passwd pia | cut -d: -f6)" = "$home" ] || die 'pia 账户与预期不符。'
  else
    [ ! -e "$home" ] && [ ! -L "$home" ] || die '已有 /home/pia，拒绝接管。'
    [ ! -e "$account" ] || die '请先检查上次安装记录 /etc/pia-account.uid。'
    useradd --system --create-home --home-dir "$home" --shell /usr/sbin/nologin pia
  fi
  service_uid=$(id -u pia)
  if [ ! -e "$account" ]; then echo "$service_uid" >"$account"; fi
  # Only the target user writes below its home, including on upgrades.
  dest=$home/.local/share/pia
  as_pia() { runuser -u pia -- env -i HOME="$home" PATH=/usr/local/bin:/usr/bin:/bin "$@"; }
  as_pia mkdir -p "$dest" "$home/.pia"
  if [ "$version" != source ]; then
    as_pia mkdir -p "$dest/releases"
    dest=$(as_pia mktemp -d "$dest/releases/$version.XXXXXX")
    case "$dest" in "$home/.local/share/pia/releases/$version."??????) ;; *) die '安装目录无效。';; esac
    case "$dest" in *[!a-zA-Z0-9._/-]*) die '安装目录无效。';; esac
  fi
  archive=$(mktemp)
  trap 'rm -f "$archive"' EXIT
  tar cf "$archive" package.json bun.lock src prompts
  as_pia tar xf - -C "$dest" <"$archive"
  as_pia sh -ec '
    cd "$1"
    cat > bun.new
    chmod 755 bun.new
    mv -f bun.new bun
    ./bun install --production --frozen-lockfile --ignore-scripts
    mkdir -p "$HOME/.local/bin"
    ln -sfn "$1/bun" "$HOME/.local/bin/bun"
    chmod 700 "$HOME/.pia"
  ' sh "$dest" <"$bun"
  app=$dest
  bun=$dest/bun
else
  [ ! -L "$home/.pia" ] || die '拒绝使用符号链接数据目录。'
  mkdir -p "$home/.pia"
  chmod 700 "$home/.pia"
fi
mkdir -p "$(dirname "$bin")" "$(dirname "$unit")"
launcher=$(mktemp "$bin.XXXXXX")
service=$(mktemp "$unit.XXXXXX")
cat >"$launcher" <<EOF2
#!/bin/sh
$marker
# pia-scope=$scope
export PIA_SERVICE_SCOPE=$scope
export PIA_VERSION='$version'
if [ "\${1:-}" = --version ]; then echo "pia $version"; exit 0; fi
if [ "\${1:-}" = update ]; then
scope='$scope'
installer_uid='$uid'
install_home='$home'
installed_version='$version'
EOF2
cat deploy/bootstrap.sh >>"$launcher"
printf '\nexit 0\nfi\n' >>"$launcher"
cat >>"$launcher" <<EOF2
if [ "\${1:-}" = uninstall ]; then
scope='$scope'
installer_uid='$uid'
service_uid='${service_uid:-$uid}'
data='$home/.pia'
app='$app'
bin='$bin'
unit='$unit'
bash_file='$bash_file'
zsh_file='$zsh_file'
fish_file='$fish_file'
EOF2
cat deploy/uninstall.sh >>"$launcher"
printf 'exit 0\nfi\n' >>"$launcher"
if [ "$scope" = dedicated ]; then
  cat >>"$launcher" <<'EOF2'
if [ "$(id -u)" = 0 ]; then
  exec /usr/sbin/runuser -u pia -- env -i HOME=/home/pia USER=pia LOGNAME=pia TERM="${TERM:-xterm}" PATH=/home/pia/.local/bin:/usr/local/bin:/usr/bin:/bin /usr/local/bin/pia "$@"
elif [ "$(id -u)" != "$(id -u pia)" ]; then
  if [ "${1:-}" = __complete ]; then
    exec sudo -n -H -u pia -- /usr/local/bin/pia "$@"
  fi
  exec sudo -H -u pia -- /usr/local/bin/pia "$@"
fi
export HOME=/home/pia PIA_HOME=/home/pia/.pia
cd /home/pia || exit 1
EOF2
fi
cat >>"$launcher" <<EOF2
exec "$bun" --no-env-file "$app/src/cli.ts" "\$@"
EOF2
# Never have the system manager read an unprivileged user's environment file as root.
env_line="EnvironmentFile=-$home/.pia/telegram.env"
if [ "$scope" = dedicated ]; then env_line=; fi
cat >"$service" <<EOF2
$marker
# pia-scope=$scope
[Unit]
Description=pia personal assistant
After=network-online.target

[Service]
Type=simple
$user_line
WorkingDirectory=$app
Environment=HOME=$home
Environment=PATH=$(dirname "$bun"):$home/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin
$env_line
ExecStart=$bin serve
Restart=on-failure
Environment=PIA_MANAGED_RESTART=1
SuccessExitStatus=75
RestartForceExitStatus=75
RestartSec=15
UMask=0077

[Install]
WantedBy=$target
EOF2
chmod 755 "$launcher"
chmod 644 "$service"
install_completion() {
  mkdir -p "$(dirname "$1")"
  tmp=$(mktemp "$1.XXXXXX")
  # Zsh requires #compdef on the first line. Copy only from the trusted checkout.
  {
    cat "$2"
    printf '\n%s\n# pia-scope=%s\n' "$marker" "$scope"
  } >"$tmp"
  chmod 644 "$tmp"
  mv -f "$tmp" "$1"
}
install_completion "$bash_file" src/completions/pia.sh
install_completion "$zsh_file" src/completions/pia.sh
install_completion "$fish_file" src/completions/pia.fish
mv -f "$launcher" "$bin"
mv -f "$service" "$unit"
ctl daemon-reload
