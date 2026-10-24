#!/usr/bin/env bash
# Builds the universal macOS release and writes the three files a GitHub
# release of mkakim95/sonicdb-releases carries:
#
#   SonicDB-macos-universal.zip         the app, packed with ditto
#   SonicDB-macos-universal.zip.sha256  what scripts/install.sh checks
#   install.sh                          the one-command installer
#
# The version comes from src-tauri/tauri.conf.json and the files land in
# src-tauri/target/sonicdb-release/v<version>/. With --publish, the script
# also creates the public release v<version> through an authenticated gh;
# without it, nothing leaves this machine. Set APPLE_SIGNING_IDENTITY to sign
# with a certificate from Keychain; otherwise the bundle gets an ad-hoc
# signature.

set -euo pipefail

cd "$(dirname "$0")/.."

REPOSITORY="mkakim95/sonicdb-releases"
ARCHIVE="SonicDB-macos-universal.zip"
VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
APP="src-tauri/target/universal-apple-darwin/release/bundle/macos/SonicDB.app"
OUT="src-tauri/target/sonicdb-release/v$VERSION"

fail() {
  printf 'release: %s\n' "$1" >&2
  exit 1
}

PUBLISH=false
case "${1:-}" in
  "") ;;
  --publish) PUBLISH=true ;;
  *) fail "usage: bash scripts/release-macos.sh [--publish]" ;;
esac
[ "$#" -le 1 ] || fail "usage: bash scripts/release-macos.sh [--publish]"

[ "$(uname -s)" = "Darwin" ] || fail "the macOS release is built on macOS."
# A published version is never rebuilt under the same tag, so check before
# spending minutes on a build.
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  if gh release view "v$VERSION" --repo "$REPOSITORY" >/dev/null 2>&1; then
    fail "release v$VERSION already exists in $REPOSITORY. Raise the version first."
  fi
elif [ "$PUBLISH" = true ]; then
  fail "--publish needs the GitHub CLI, signed in: brew install gh && gh auth login"
fi
for target in aarch64-apple-darwin x86_64-apple-darwin; do
  rustup target list --installed | grep -qx "$target" ||
    fail "missing Rust target $target. Run: rustup target add $target"
done
git diff --quiet HEAD -- src src-tauri package.json package-lock.json ||
  fail "src, src-tauri or the npm manifests have uncommitted changes; a release is built from a commit."

printf 'Building SonicDB %s for Apple Silicon and Intel...\n' "$VERSION"
npx tauri build --bundles app --target universal-apple-darwin

EXECUTABLE="$APP/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist")"
ARCHS="$(lipo -archs "$EXECUTABLE")"
case " $ARCHS " in
  *" x86_64 "*) ;;
  *) fail "$EXECUTABLE lacks x86_64 (has: $ARCHS)." ;;
esac
case " $ARCHS " in
  *" arm64 "*) ;;
  *) fail "$EXECUTABLE lacks arm64 (has: $ARCHS)." ;;
esac
BUNDLED="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")"
[ "$BUNDLED" = "$VERSION" ] || fail "the bundle says $BUNDLED, tauri.conf.json says $VERSION."

# Without a configured identity the linker signs only the executable. Sealing
# the whole bundle keeps its resources covered and lets codesign verify it.
if [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  codesign --force --sign - "$APP"
fi
codesign --verify --strict --verbose=2 "$APP"

rm -rf "$OUT"
mkdir -p "$OUT"
ditto -c -k --keepParent "$APP" "$OUT/$ARCHIVE"
(cd "$OUT" && shasum -a 256 "$ARCHIVE" >"$ARCHIVE.sha256")
cp scripts/install.sh "$OUT/install.sh"

printf '\nSonicDB %s (%s) is ready in %s:\n' "$VERSION" "$ARCHS" "$OUT"
ls -l "$OUT"
if [ "$PUBLISH" = false ]; then
  printf '\nTo publish, run again with --publish, or create release v%s in https://github.com/%s and attach all three files.\n' "$VERSION" "$REPOSITORY"
  exit 0
fi

gh release create "v$VERSION" --repo "$REPOSITORY" --target main \
  --title "SonicDB $VERSION" \
  --notes "Universal macOS build for Apple Silicon and Intel, from source commit $(git rev-parse --short HEAD).

Install or update:

\`\`\`sh
curl -fsSL https://github.com/$REPOSITORY/releases/latest/download/install.sh | bash
\`\`\`

SHA-256 of $ARCHIVE: $(cut -d' ' -f1 "$OUT/$ARCHIVE.sha256")" \
  "$OUT/$ARCHIVE" "$OUT/$ARCHIVE.sha256" "$OUT/install.sh"
