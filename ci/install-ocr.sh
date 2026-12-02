#!/usr/bin/env bash
# Installs the pinned open-code-review (OCR) release binary, the oracle for the M1 selector gate.
# OCR never runs in production and is never installed through npm. The release's sha256sum.txt is
# checked against its pinned sha256 first, then the binary against its line in that file.
# Usage: ci/install-ocr.sh <install dir>. Puts the binary at <install dir>/bin/ocr.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <install dir>" >&2
  exit 2
fi

# v1.14.7 has the same selection tables as alibaba/open-code-review@03058127, which
# src/selection-tables.ts is ported from; the two commits between them don't touch selection.
version=v1.14.7
sums_sha256=00f4991af39e4693c614450d915d10d395ed20ef5f996db57a96c94564e1f2b3

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) asset=opencodereview-linux-amd64 ;;
  Linux-aarch64 | Linux-arm64) asset=opencodereview-linux-arm64 ;;
  *)
    echo "install-ocr: unsupported platform $(uname -s) $(uname -m)" >&2
    exit 1
    ;;
esac

install_dir=$1
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT
mkdir -p "$install_dir/bin"

download() {
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 \
    --output "$work_dir/$1" "https://github.com/alibaba/open-code-review/releases/download/$version/$1"
}

download sha256sum.txt
if ! echo "$sums_sha256  $work_dir/sha256sum.txt" | sha256sum --check --strict --quiet; then
  echo "install-ocr: sha256sum.txt for $version doesn't match its pinned sha256" >&2
  exit 1
fi
expected=$(awk -v name="$asset" '$2 == name { print $1 }' "$work_dir/sha256sum.txt")
if [[ ! $expected =~ ^[0-9a-f]{64}$ ]]; then
  echo "install-ocr: sha256sum.txt has no entry for $asset" >&2
  exit 1
fi

download "$asset"
if ! echo "$expected  $work_dir/$asset" | sha256sum --check --strict --quiet; then
  echo "install-ocr: sha256 mismatch for $asset" >&2
  exit 1
fi
install -m 0755 "$work_dir/$asset" "$install_dir/bin/ocr"
OCR_HOME=$work_dir/home "$install_dir/bin/ocr" version | head -n 1
