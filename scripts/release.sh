#!/bin/sh
set -eu
version=v$(bun --no-env-file -e 'console.log(require("./package.json").version)')
echo "$version" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$'
[ "${1:-$version}" = "$version" ] || { echo "标签与 package.json 不一致：$version" >&2; exit 1; }
mkdir -p dist
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git archive -o "$stage/source.tar" HEAD package.json bun.lock src prompts scripts deploy README.md docs
tar xf "$stage/source.tar" -C "$stage"
cd "$stage"
[ "v$(bun --no-env-file -e 'console.log(require("./package.json").version)')" = "$version" ] || exit 1
echo "$version" > VERSION
tar czf pia.tar.gz VERSION package.json bun.lock src prompts scripts deploy README.md docs
sha256sum pia.tar.gz > SHA256SUMS
cp deploy/bootstrap.sh "$OLDPWD/dist/install.sh"
cp VERSION pia.tar.gz SHA256SUMS "$OLDPWD/dist/"
echo "已打包 HEAD：$version"
