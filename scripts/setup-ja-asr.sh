#!/bin/bash
set -euo pipefail
umask 077
project="$(cd "$(dirname "$0")/.." && pwd)"
archive="$project/models/ASR-Mac.zip"
root="${KI_JA_ASR_DIR:-${KI_DATA_DIR:-$project/.ki}/models/ASR-Mac}"
[[ "$(uname -s)" == Darwin ]] || { echo "ASR-Mac は macOS 用です。" >&2; exit 1; }
[[ "$root" != 0 ]] || { echo "KI_JA_ASR_DIR=0 で無効になっています。" >&2; exit 1; }
expected=ebfe03725d89aa62852332e2739d9a1bedc38b07e0e85df474446b9712becd98
printf '%s  %s\n' "$expected" "$archive" | shasum -a 256 -c -
if [[ ! -e "$root" ]]; then
    mkdir -p "$(dirname "$root")"
    work="$(mktemp -d "$(dirname "$root")/asr-mac.XXXXXXXX")"
    trap 'rm -rf -- "$work"' EXIT
    unzip -q "$archive" -d "$work"
    mv "$work/ASR-Mac" "$root"
fi
unzip -p "$archive" ASR-Mac/SHA256SUMS | (cd "$root" && shasum -a 256 -c -)
bash "$root/run.command" --demo
runtime="$root/.runtime-arm64-mlx"
if [[ -x "$runtime/env/bin/python" && ! -f "$runtime/ja-readings-ready" ]]; then
    "$runtime/uv" --no-config pip install --python "$runtime/env/bin/python" --only-binary :all: \
        'pykakasi==2.3.0' 'deprecated==3.0.1' 'jaconv==0.5.0' 'wrapt==2.5.2'
    touch "$runtime/ja-readings-ready"
fi
if [[ -x "$runtime/env/bin/python" && ! -f "$runtime/ja-alignment-ready" ]]; then
    "$runtime/uv" --no-config pip install --python "$runtime/env/bin/python" --only-binary :all: \
        'nagisa==0.2.11' 'DyNet38==2.2' 'six==1.17.0' 'cython==3.3.2'
    touch "$runtime/ja-alignment-ready"
fi
