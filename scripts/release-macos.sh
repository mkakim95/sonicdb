#!/usr/bin/env bash
# Build a committed source tree locally. Sign the sealed universal app and
# write installer and updater assets from the same bundle. Publishing is
# handled by release.ts only after the source commit has been pushed.
set -euo pipefail
cd "$(dirname "$0")/.."

fail() {
  printf 'release: %s\n' "$1" >&2
  exit 1
}
case "${1:-}" in
  "") ;;
  --publish) exec node scripts/release.ts --resume ;;
  *) fail "usage: bash scripts/release-macos.sh [--publish]" ;;
esac
[ "$#" -le 1 ] || fail "usage: bash scripts/release-macos.sh [--publish]"
[ "$(uname -s)" = "Darwin" ] || fail "the macOS release is built on macOS."
[ -z "$(git status --porcelain)" ] || fail "commit or stash changes before building a release."

VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
COMMIT="$(git rev-parse HEAD)"
APP="src-tauri/target/universal-apple-darwin/release/bundle/macos/SonicDB.app"
OUT="src-tauri/target/sonicdb-release/v$VERSION"
ARCHIVE="SonicDB-macos-universal.zip"
for target in aarch64-apple-darwin x86_64-apple-darwin; do
  rustup target list --installed | grep -qx "$target" || fail "run rustup target add $target first."
done

if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  [ -f .release-keys/updater.key ] || fail "restore .release-keys/updater.key from your backup."
  TAURI_SIGNING_PRIVATE_KEY="$(cat .release-keys/updater.key)"
elif [ -f "$TAURI_SIGNING_PRIVATE_KEY" ]; then
  TAURI_SIGNING_PRIVATE_KEY="$(cat "$TAURI_SIGNING_PRIVATE_KEY")"
fi
export TAURI_SIGNING_PRIVATE_KEY
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"

printf 'Building SonicDB %s for Apple Silicon and Intel...\n' "$VERSION"
[ -z "${APPLE_SIGNING_IDENTITY:-}" ] || fail "Use the local ad-hoc distribution configuration."
npx tauri build --bundles app --target universal-apple-darwin
EXECUTABLE="$APP/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist")"
ARCHS="$(lipo -archs "$EXECUTABLE")"
case " $ARCHS " in *" x86_64 "*) ;; *) fail "the app lacks x86_64." ;; esac
case " $ARCHS " in *" arm64 "*) ;; *) fail "the app lacks arm64." ;; esac
BUNDLED="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")"
[ "$BUNDLED" = "$VERSION" ] || fail "the bundle version differs from tauri.conf.json."

mkdir -p "$APP/Contents/Resources"
cp LICENSE THIRD_PARTY_NOTICES.md "$APP/Contents/Resources/"
codesign --force --sign - "$APP"
codesign --verify --strict --verbose=2 "$APP"
mkdir -p "$OUT"
(
  work="$(mktemp -d "$OUT/dmg.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  dmg="SonicDB-macos-universal.dmg"
  mkdir "$work/image"
  ditto "$APP" "$work/image/SonicDB.app"
  ln -s /Applications "$work/image/Applications"
  hdiutil create -quiet -volname SonicDB -srcfolder "$work/image" -format UDZO "$work/$dmg"
  # macOS can briefly hold the image open after creation.
  for attempt in 1 2 3 4; do
    if LC_ALL=C hdiutil verify "$work/$dmg" >"$work/verify.log" 2>&1; then
      break
    fi
    if [ "$attempt" -eq 4 ] || ! grep -q "Resource temporarily unavailable" "$work/verify.log"; then
      cat "$work/verify.log" >&2
      fail "could not verify the disk image."
    fi
    sleep "$attempt"
  done
  mv -f "$work/$dmg" "$OUT/$dmg"
  (cd "$OUT" && shasum -a 256 "$dmg" > "$dmg.sha256")
)
ditto -c -k --keepParent "$APP" "$OUT/$ARCHIVE"
(cd "$OUT" && shasum -a 256 "$ARCHIVE" >"$ARCHIVE.sha256")
cp scripts/install.sh "$OUT/install.sh"
# Package after codesign so manual installs and in-app updates carry the same
# sealed app. macOS metadata is unnecessary in the updater tar archive.
COPYFILE_DISABLE=1 tar -czf "$OUT/SonicDB.app.tar.gz" -C "$(dirname "$APP")" SonicDB.app
npx tauri signer sign "$OUT/SonicDB.app.tar.gz"
node scripts/release-artifacts.ts "$VERSION" "$COMMIT"
printf '\nSonicDB %s (%s) is ready in %s.\nPublish with: npm run release -- --publish\n' "$VERSION" "$ARCHS" "$OUT"
