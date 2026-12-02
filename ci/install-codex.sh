#!/usr/bin/env bash
# Installs Codex from its pinned codex-package release asset. The asset is checked
# against codex-package_SHA256SUMS, whose own sha256 is pinned here, and unpacked
# whole, so the bundled codex-resources/bwrap and codex-path/rg stay beside bin/codex.
# Usage: ci/install-codex.sh <install dir>
# Prints <install dir>/codex/bin/codex and adds its directory to $GITHUB_PATH when set.
# CODEX_DOWNLOAD_BASE replaces the release URL, for a mirror; the checks still apply.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <install dir>" >&2
  exit 2
fi

version=0.173.0
sums_sha256=5bbc523c8f04b085a49dbd884cb7b3dc715dd146ca6162a370622d2b4d86eb99
base=${CODEX_DOWNLOAD_BASE:-https://github.com/openai/codex/releases/download/rust-v${version}}

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x86_64-unknown-linux-musl ;;
  Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-musl ;;
  *)
    echo "install-codex: unsupported platform $(uname -s) $(uname -m)" >&2
    exit 1
    ;;
esac

asset=codex-package-${target}.tar.gz
install_dir=$1
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT

fetch() {
  curl --fail --silent --show-error --location --proto '=https,file' --retry 3 --output "$work_dir/$1" "$base/$1"
}

fetch codex-package_SHA256SUMS
if ! echo "$sums_sha256  $work_dir/codex-package_SHA256SUMS" | sha256sum --check --strict --quiet; then
  echo "install-codex: sha256 mismatch for codex-package_SHA256SUMS from $base" >&2
  exit 1
fi
expected=$(awk -v asset="$asset" '$2 == asset { print $1 }' "$work_dir/codex-package_SHA256SUMS")
if [[ -z $expected ]]; then
  echo "install-codex: codex-package_SHA256SUMS lists no $asset" >&2
  exit 1
fi
fetch "$asset"
if ! echo "$expected  $work_dir/$asset" | sha256sum --check --strict --quiet; then
  echo "install-codex: sha256 mismatch for $asset from $base" >&2
  exit 1
fi

rm -rf "$install_dir/codex"
mkdir -p "$install_dir/codex"
tar -xzf "$work_dir/$asset" -C "$install_dir/codex"
for part in bin/codex codex-resources/bwrap codex-path/rg; do
  if [[ ! -x $install_dir/codex/$part ]]; then
    echo "install-codex: $asset has no $part" >&2
    exit 1
  fi
done

if [[ -n ${GITHUB_PATH:-} ]]; then
  echo "$install_dir/codex/bin" >>"$GITHUB_PATH"
fi
"$install_dir/codex/bin/codex" --version >&2
echo "$install_dir/codex/bin/codex"
