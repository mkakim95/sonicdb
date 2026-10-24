#!/usr/bin/env bash
# Builds the universal macOS release and writes the three files a GitHub
# release of mkakim95/sonicdb-releases carries:
#
#   SonicDB-macos-universal.zip         the app, packed with ditto
#   SonicDB-macos-universal.zip.sha256  what scripts/install.sh checks
#   install.sh                          the one-command installer
#
# The version comes from src-tauri/tauri.conf.json and the files land in
# src-tauri/target/sonicdb-release/v<version>/. Publishing them stays a
# separate, deliberate step: create a release tagged v<version> and attach
# all three. Set APPLE_SIGNING_IDENTITY to sign with a certificate from
# Keychain; otherwise the bundle gets an ad-hoc signature.

set -euo pipefail

cd "$(dirname "$0")/.."

ARCHIVE="SonicDB-macos-universal.zip"
VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
APP="src-tauri/target/universal-apple-darwin/release/bundle/macos/SonicDB.app"
OUT="src-tauri/target/sonicdb-release/v$VERSION"

fail() {
  printf 'release: %s\n' "$1" >&2
  exit 1
}

[ "$(uname -s)" = "Darwin" ] || fail "the macOS release is built on macOS."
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
printf '\nPublish: create release v%s in https://github.com/mkakim95/sonicdb-releases and attach all three files.\n' "$VERSION"
