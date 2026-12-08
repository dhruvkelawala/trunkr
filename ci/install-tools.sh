#!/usr/bin/env bash
# Installs CI's tools from pinned release downloads, each checked by sha256
# before it is unpacked. Usage: ci/install-tools.sh <install dir> [bun]
# Puts the tools in <install dir>/bin and adds that to $GITHUB_PATH when set.
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 || ( $# -eq 2 && $2 != bun ) ]]; then
  echo "usage: $0 <install dir> [bun]" >&2
  exit 2
fi

case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *)
    echo "install-tools: unsupported architecture $(uname -m)" >&2
    exit 1
    ;;
esac

bun_version=1.4.5
actionlint_version=1.7.12
zizmor_version=1.33.1
shellcheck_version=0.11.0

# <tool> <url> <sha256>, one line per tool for this architecture.
if [[ $arch == x64 ]]; then
  downloads="
bun https://github.com/oven-sh/bun/releases/download/bun-v${bun_version}/bun-linux-x64.zip 94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
actionlint https://github.com/rhysd/actionlint/releases/download/v${actionlint_version}/actionlint_${actionlint_version}_linux_amd64.tar.gz 8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
zizmor https://github.com/zizmorcore/zizmor/releases/download/v${zizmor_version}/zizmor-x86_64-unknown-linux-gnu.tar.gz 3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43
shellcheck https://github.com/koalaman/shellcheck/releases/download/v${shellcheck_version}/shellcheck-v${shellcheck_version}.linux.x86_64.tar.gz b7af85e41cc99489dcc21d66c6d5f3685138f06d34651e6d34b42ec6d54fe6f6
"
else
  downloads="
bun https://github.com/oven-sh/bun/releases/download/bun-v${bun_version}/bun-linux-aarch64.zip 18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84
actionlint https://github.com/rhysd/actionlint/releases/download/v${actionlint_version}/actionlint_${actionlint_version}_linux_arm64.tar.gz 325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6
zizmor https://github.com/zizmorcore/zizmor/releases/download/v${zizmor_version}/zizmor-aarch64-unknown-linux-gnu.tar.gz aa487c792a7cbbe86e4f8dccd3b66de33b3b51813c090aaa0842d7ea08a3fc35
shellcheck https://github.com/koalaman/shellcheck/releases/download/v${shellcheck_version}/shellcheck-v${shellcheck_version}.linux.aarch64.tar.gz 68a8133197a50beb8803f8d42f9908d1af1c5540d4bb05fdfca8c1fa47decefc
"
fi

install_dir=$1
only=${2-}
bin_dir="$install_dir/bin"
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT
mkdir -p "$bin_dir"
installed=()

while read -r tool url sha256; do
  [[ -n $tool ]] || continue
  [[ -z $only || $tool == "$only" ]] || continue
  archive="$work_dir/${url##*/}"
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 --output "$archive" "$url"
  if ! echo "$sha256  $archive" | sha256sum --check --strict --quiet; then
    echo "install-tools: sha256 mismatch for $tool from $url" >&2
    exit 1
  fi
  unpack_dir="$work_dir/$tool"
  mkdir -p "$unpack_dir"
  case "$archive" in
    *.zip) unzip -q "$archive" -d "$unpack_dir" ;;
    *.tar.gz) tar -xzf "$archive" -C "$unpack_dir" ;;
  esac
  found=$(find "$unpack_dir" -type f -name "$tool" -print -quit)
  if [[ -z $found ]]; then
    echo "install-tools: no $tool binary in ${url##*/}" >&2
    exit 1
  fi
  install -m 0755 "$found" "$bin_dir/$tool"
  installed+=("$tool")
done <<<"$downloads"

if [[ -n ${GITHUB_PATH:-} ]]; then
  echo "$bin_dir" >>"$GITHUB_PATH"
fi

for tool in "${installed[@]}"; do
  printf '%s: %s\n' "$tool" "$("$bin_dir/$tool" --version | grep -m 1 -E '[0-9]+\.[0-9]+\.[0-9]+')"
done
