#!/usr/bin/env bash
# Installs the pinned Pi coding agent for trunkr's Pi engine. ci/pi/bun.lock pins Pi and
# every package it depends on by sha512, and Pi's own entry must carry the integrity pinned
# here, so a lockfile edited to name another build is refused before anything is fetched.
# Install scripts never run: Bun blocks them, and Pi works without protobufjs's postinstall.
# Usage: ci/install-pi.sh <install dir>
# Prints <install dir>/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js, which
# runs under Bun (`bun cli.js`), and sets TRUNKR_PI to it in $GITHUB_ENV when that is set.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <install dir>" >&2
  exit 2
fi

version=1.7.0
integrity=sha512-opRelA1oqV/o+cByICMYU87oiHuICeCkghHMqsZsDwDz9F6qo8HFhoH4J/wZkr6tBeFor7ryOSwEmpZsusYrbA==
package=@earendil-works/pi-coding-agent

here=$(cd "$(dirname "$0")" && pwd)
lock="$here/pi/bun.lock"
# The lockfile line for Pi itself: "<package>": ["<package>@<version>", "", {...}, "<integrity>"],
entry=$(grep -F "\"$package\": [\"$package@" "$lock" || true)
if [[ $entry != *"\"$package@$version\""* || $entry != *"\"$integrity\"]"* ]]; then
  echo "install-pi: ci/pi/bun.lock does not pin $package@$version with the pinned integrity" >&2
  exit 1
fi

install_dir=$1
target="$install_dir/pi"
rm -rf "$target"
mkdir -p "$target"
cp "$here/pi/package.json" "$lock" "$target/"
(cd "$target" && bun install --frozen-lockfile --ignore-scripts --production --no-progress --silent)

cli="$target/node_modules/$package/dist/bundle/cli.js"
installed=$(bun -e "console.log(require('$target/node_modules/$package/package.json').version)")
if [[ $installed != "$version" || ! -f $cli ]]; then
  echo "install-pi: $target holds $package $installed, not $version" >&2
  exit 1
fi
if [[ -n ${GITHUB_ENV:-} ]]; then
  echo "TRUNKR_PI=$cli" >>"$GITHUB_ENV"
fi
echo "pi: $installed" >&2
echo "$cli"
