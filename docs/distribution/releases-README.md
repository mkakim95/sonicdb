# SonicDB for macOS

Free desktop SQL workbench for PostgreSQL, ClickHouse and Amazon Redshift. Each universal build supports Apple Silicon and Intel. No SonicDB account or subscription is needed.

**SonicDB has no Apple Developer ID or notarization.** macOS or your organization may block installation. Follow your device policy.

[Latest release](https://github.com/mkakim95/sonicdb-releases/releases/latest) · [Installation and source builds](https://github.com/mkakim95/sonicdb/blob/main/docs/install.md) · [First query](https://github.com/mkakim95/sonicdb/blob/main/docs/quick-start.md)

## Install and update

1. Download the DMG and its matching SHA-256 file. In the download directory run `shasum -a 256 -c SonicDB-macos-universal.dmg.sha256`. Stop if the check fails.
2. Open the image, drag SonicDB into Applications, eject the image and open the installed copy.
3. For later versions, open **Updates** in SonicDB. The app verifies the update signature before installation. Save important work before restarting.

The ZIP and its checksum support manual installation and the optional Terminal installer. The TAR archive, signature and latest.json are for the updater. To uninstall, quit SonicDB and move the application to the Trash. Local data and Keychain entries remain until removed separately.

## Project

[Source and screenshots](https://github.com/mkakim95/sonicdb) · [Release notes](https://github.com/mkakim95/sonicdb/blob/main/CHANGELOG.md) · [MIT license](https://github.com/mkakim95/sonicdb/blob/main/LICENSE) · [Third-party notices](https://github.com/mkakim95/sonicdb/blob/main/THIRD_PARTY_NOTICES.md)

[Report a bug or request a feature](https://github.com/mkakim95/sonicdb/issues/new/choose). Issues are public. Remove private information before posting.
