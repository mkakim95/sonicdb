#!/usr/bin/env bash
# Uses only temporary SonicDB entries in the unlocked macOS Keychain.
set -euo pipefail
cd "$(dirname "$0")/.."
exec bash scripts/run-live-tests.sh keychain
