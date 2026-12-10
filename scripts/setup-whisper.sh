#!/bin/sh
set -eu

project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
model_dir="${KI_DATA_DIR:-$project_dir/.ki}/models"
mkdir -p "$model_dir"
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/ki-whisper.XXXXXX")
trap 'rm -rf -- "$build_dir"' EXIT HUP INT TERM

verify_small_model() {
  expected='ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb'
  actual=$(shasum -a 256 "$1" | cut -d ' ' -f 1)
  if [ "$actual" != "$expected" ]; then
    printf '%s\n' 'Whisper smallのSHA-256がモデルカードと一致しません。' >&2
    exit 1
  fi
}

if [ ! -f "$model_dir/ggml-small-q5_1.bin" ]; then
  curl -fLsS 'https://huggingface.co/ggerganov/whisper.cpp/resolve/f281eb4/ggml-small-q5_1.bin' -o "$build_dir/model.bin"
  verify_small_model "$build_dir/model.bin"
  mv "$build_dir/model.bin" "$model_dir/ggml-small-q5_1.bin"
fi
verify_small_model "$model_dir/ggml-small-q5_1.bin"

if [ ! -x "$model_dir/whisper-cli" ]; then
  curl -fLsS 'https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.9.6' -o "$build_dir/source.tar.gz"
  tar -xzf "$build_dir/source.tar.gz" -C "$build_dir"
  cmake -S "$build_dir/whisper.cpp-1.9.6" -B "$build_dir/build" \
    -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_METAL=OFF -DWHISPER_BUILD_TESTS=OFF
  cmake --build "$build_dir/build" --target whisper-cli --parallel 4
  install -m 755 "$build_dir/build/bin/whisper-cli" "$model_dir/whisper-cli"
fi

printf '%s\n' "$model_dir/whisper-cli" "$model_dir/ggml-small-q5_1.bin"
