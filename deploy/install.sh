#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
command -v bun >/dev/null || { echo '请先安装 Bun 1.5 或更高版本。' >&2; exit 1; }
# Only bootstrap the wizard here. Privileged changes require explicit target selection.
bun install --frozen-lockfile --ignore-scripts
exec bun --no-env-file scripts/install.ts "$@"
