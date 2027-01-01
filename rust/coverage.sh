#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

host=$(rustc -vV | awk '/^host:/ { print $2 }')
tools=${LLVM_TOOLS:-"$(rustc --print sysroot)/lib/rustlib/$host/bin"}
cargo rustc --locked --profile test --bin reddit-mcp-buddy --message-format=json \
  -- -C instrument-coverage > "$work/build.json"
binary=$(jq -er 'select(.target.name == "reddit-mcp-buddy" and .executable != null) | .executable' "$work/build.json")
LLVM_PROFILE_FILE="$work/tests-%p.profraw" "$binary"
"$tools/llvm-profdata" merge -sparse "$work"/*.profraw -o "$work/tests.profdata"
"$tools/llvm-cov" export "$binary" -summary-only -instr-profile="$work/tests.profdata" src/write.rs |
  jq -e '.data[0].totals | [.lines, .functions, .regions] | ., all(.count > 0 and .covered == .count)'
