# Install SonicDB on macOS

SonicDB runs on Apple Silicon and Intel Macs. **The application is ad-hoc signed and has no Apple Developer ID or notarization.** macOS or a managed device policy may block it. Respect your device policy. If you cannot run a download, consider building from reviewed source where allowed.

## Disk image

1. Open the [latest release](https://github.com/mkakim95/sonicdb-releases/releases/latest). From 0.1.7 onward, download both `SonicDB-macos-universal.dmg` and `SonicDB-macos-universal.dmg.sha256` to the same directory.
2. In Terminal, change to that directory and run `shasum -a 256 -c SonicDB-macos-universal.dmg.sha256`. Stop if verification fails. This checks the download against the published digest. It does not independently authenticate the publisher.
3. Open the disk image and drag SonicDB into Applications. Eject the image and launch the installed copy. If updating manually, quit the existing app first.

## ZIP and Terminal options

Alternatively, download the ZIP and its matching checksum from the same release. Run `shasum -a 256 -c SonicDB-macos-universal.zip.sha256`, then extract the verified ZIP and move SonicDB.app to Applications.

To use the installer, download `install.sh` from the release, [review its source](../scripts/install.sh) and run `bash install.sh` from the download directory if you trust it. It downloads the latest ZIP, verifies the published checksum and installs the app in `/Applications` or `~/Applications` without sudo. Quit SonicDB before replacing an existing installation. macOS may ask for Keychain permission again.

## Build from source

With the [development prerequisites](development.md#develop) installed, review the checkout and run `npm ci && npm run build:desktop` from its root. Find the bundle in `src-tauri/target/release/bundle/macos/`. This is a local build for your Mac.

[Run your first query](quick-start.md)

## Update an installed app

1. Launch the installed `SonicDB.app`. It checks for a newer published version at startup. You can also open **Updates** to check manually, including when the app was already open when a release was published.
2. A dot on the icon means an update is available. Click it to see the version and release notes. If your version is current, the window says **You're up to date**.
3. Click **Update and Restart**. SonicDB downloads the package, verifies its signature against the trusted public key, and installs it. Keep the app open until installation finishes. A download or verification failure appears in the update window and can be retried.
4. Before restarting, SonicDB uses its usual SQL-file, table-edit and transaction protection. Resolve any prompts to save files, keep workspace drafts, apply table edits, or discard pending work. If you cancel the restart, the update stays installed; reopen the icon and choose **Restart SonicDB** when ready.

Updates are offered only when the published version is newer. Debug builds, browser previews and executables outside a macOS `.app` bundle cannot install updates. The original **0.1.0** release has no updater: install the first release containing this feature manually using the installer above. Later releases can be installed from the update icon.

## Uninstall

To uninstall, move `SonicDB.app` to the Trash. Profiles, history, saved queries and settings stay in `~/Library/Application Support/com.sonicdb.app`, and saved passwords stay in Keychain under `com.sonicdb.app.connections`. Delete those as well to remove everything.
