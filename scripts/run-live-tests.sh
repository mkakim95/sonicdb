#!/usr/bin/env bash
# Runs ignored tests against services already provisioned by a live runner.
set -euo pipefail
cd "$(dirname "$0")/.."

mode=${1:-server}
filter=${2:-live_}
test_args=(--ignored --test-threads=1 --nocapture)
case "$mode" in
  server)
    # The whole credential namespace is separate, including recovery tests.
    test_args+=(--skip connections::credentials::)
    ;;
  all) ;;
  keychain)
    if [ "$(uname -s)" != Darwin ]; then
      echo "The Keychain live runner requires macOS." >&2
      exit 1
    fi
    filter=connections::credentials::
    ;;
  *)
    echo "Usage: bash scripts/run-live-tests.sh [server|all|keychain] [filter]" >&2
    exit 2
    ;;
esac

cargo_args=(test --lib --manifest-path src-tauri/Cargo.toml --locked "$filter")
# libtest exits successfully for an empty filter. Listing the same ignored
# selection first prevents a misspelling from making an integration check pass.
selection=$(cargo "${cargo_args[@]}" -- "${test_args[@]}" --list --format terse)
count=$(printf '%s\n' "$selection" | awk '/: test$/ { count++ } END { print count+0 }')
if [ "$count" -eq 0 ]; then
  echo "No ignored tests matched '$filter' in $mode mode." >&2
  exit 1
fi
printf 'Running %s ignored tests in %s mode:\n%s\n' "$count" "$mode" "$selection"
cargo "${cargo_args[@]}" -- "${test_args[@]}"
