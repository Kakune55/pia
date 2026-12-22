#!/bin/sh
# Run from a stable checkout inside a dedicated systemd container.
set -eu
if [ "$(id -u)" != 0 ] || [ "${HOME:-}" != /root ]; then
  echo 'This installer targets a dedicated container with /root as HOME.' >&2
  exit 1
fi
cd "$(dirname "$0")/.."
app=$(pwd -P)
bun=$(command -v bun) || { echo 'Install Bun first.' >&2; exit 1; }
case "$app:$bun" in
  *[!a-zA-Z0-9._:/-]*) echo 'Use simple absolute paths for the checkout and Bun.' >&2; exit 1 ;;
esac
for file in /usr/local/bin/pia /etc/systemd/system/pia.service; do
  if [ -e "$file" ] && ! grep -q '^# Managed by pia deploy/install.sh$' "$file"; then
    echo "Refusing to replace unmanaged $file" >&2
    exit 1
  fi
done
"$bun" install --frozen-lockfile --production
install -d -m 700 /root/.pia
install -d /usr/local/bin
cat >/usr/local/bin/pia <<EOF
#!/bin/sh
# Managed by pia deploy/install.sh
exec "$bun" --no-env-file "$app/src/cli.ts" "\$@"
EOF
chmod 755 /usr/local/bin/pia
cat >/etc/systemd/system/pia.service <<EOF
# Managed by pia deploy/install.sh
[Unit]
Description=pia Telegram assistant
Wants=network-online.target
After=network-online.target
ConditionPathExists=/root/.pia/telegram.env

[Service]
Type=simple
WorkingDirectory=$app
Environment=HOME=/root
Environment=PATH=$(dirname "$bun"):/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin
EnvironmentFile=/root/.pia/telegram.env
ExecStart=/usr/local/bin/pia serve
Restart=on-failure
RestartSec=15
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
echo 'Installed pia. Test: pia -p "hello"'
echo 'After configuring /root/.pia/telegram.env: systemctl enable --now pia'
