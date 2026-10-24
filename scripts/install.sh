#!/usr/bin/env bash
# Installs or updates SonicDB on macOS from the latest public release:
#
#   curl -fsSL https://github.com/mkakim95/sonicdb-releases/releases/latest/download/install.sh | bash
#
# The archive is checked against its published SHA-256 before anything is
# replaced, and an existing SonicDB.app is swapped out only once the new one
# is unpacked beside it. SONICDB_DOWNLOAD_BASE and SONICDB_INSTALL_DIR
# override where the release comes from and where the app goes (tests use
# them; nobody else needs to).
#
# Everything runs from main at the bottom, so a download cut short while the
# script is piped into bash executes nothing.

set -euo pipefail

ARCHIVE="SonicDB-macos-universal.zip"
APP="SonicDB.app"
DEFAULT_BASE="https://github.com/mkakim95/sonicdb-releases/releases/latest/download"

# Global, because the exit trap runs after main has returned.
TARGET=""
WORK=""
STAGING=""

fail() {
  printf 'SonicDB installer: %s\n' "$1" >&2
  exit 1
}

install_dir() {
  if [ -n "${SONICDB_INSTALL_DIR:-}" ]; then
    printf '%s\n' "$SONICDB_INSTALL_DIR"
  elif [ -w /Applications ]; then
    printf '%s\n' /Applications
  else
    printf '%s\n' "$HOME/Applications"
  fi
}

# A swap that stopped half way puts the previous app back.
cleanup() {
  if [ -n "$STAGING" ] && [ -d "$STAGING/previous/$APP" ] && [ ! -e "$TARGET" ]; then
    mv "$STAGING/previous/$APP" "$TARGET" || true
  fi
  if [ -n "$STAGING" ]; then rm -rf "$STAGING"; fi
  if [ -n "$WORK" ]; then rm -rf "$WORK"; fi
}

main() {
  [ "$(uname -s)" = "Darwin" ] || fail "SonicDB runs on macOS only."

  local base="${SONICDB_DOWNLOAD_BASE:-$DEFAULT_BASE}"
  local destination
  destination="$(install_dir)"
  TARGET="$destination/$APP"

  if pgrep -f "$TARGET/Contents/MacOS/" >/dev/null 2>&1; then
    fail "SonicDB is running. Quit it, then run the installer again."
  fi

  WORK="$(mktemp -d "${TMPDIR:-/tmp}/sonicdb-install.XXXXXX")"
  trap cleanup EXIT

  printf 'Downloading SonicDB...\n'
  curl -fsSL "$base/$ARCHIVE" -o "$WORK/$ARCHIVE" ||
    fail "Could not download $base/$ARCHIVE."
  curl -fsSL "$base/$ARCHIVE.sha256" -o "$WORK/$ARCHIVE.sha256" ||
    fail "Could not download $base/$ARCHIVE.sha256."

  local expected actual
  expected="$(awk 'NR == 1 { print $1 }' "$WORK/$ARCHIVE.sha256")"
  actual="$(shasum -a 256 "$WORK/$ARCHIVE" | awk '{ print $1 }')"
  [ -n "$expected" ] && [ "$expected" = "$actual" ] ||
    fail "The download does not match its published checksum. Nothing was changed."

  mkdir -p "$destination"
  # Unpacked next to the target, so the final rename stays on one volume.
  STAGING="$(mktemp -d "$destination/.sonicdb-install.XXXXXX")"
  ditto -x -k "$WORK/$ARCHIVE" "$STAGING/new" ||
    fail "Could not unpack the download. Nothing was changed."
  [ -f "$STAGING/new/$APP/Contents/Info.plist" ] ||
    fail "The download does not contain $APP. Nothing was changed."

  local version
  version="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" \
    "$STAGING/new/$APP/Contents/Info.plist" 2>/dev/null || printf 'unknown')"

  if [ -e "$TARGET" ]; then
    mkdir -p "$STAGING/previous"
    mv "$TARGET" "$STAGING/previous/$APP"
  fi
  mv "$STAGING/new/$APP" "$TARGET"
  # curl does not quarantine what it downloads; this only covers a copy
  # that arrived some other way.
  xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true

  printf 'SonicDB %s installed in %s\n' "$version" "$destination"
  printf 'Open it from Launchpad or with: open "%s"\n' "$TARGET"
}

main "$@"
