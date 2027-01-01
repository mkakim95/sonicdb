# Releasing SonicDB on macOS

## Publish from your Mac

Releases are built locally and hosted in [mkakim95/sonicdb-releases](https://github.com/mkakim95/sonicdb-releases). GitHub Releases hosts the files and manifest. All builds and checks run locally. Set up the GitHub CLI (`brew install gh`, then `gh auth login`) with write access to both `mkakim95/sonicdb` and `mkakim95/sonicdb-releases`. Install both Rust targets with `rustup target add aarch64-apple-darwin x86_64-apple-darwin`, and install the UI test browser with `npx playwright install webkit`.

For each release, commit your source changes on `main` and make sure the working tree is clean, then run from the repository root:

```sh
npm run release
```

The command performs the release in this order:

1. Check GitHub authentication and write access, the clean `main` checkout, remote branch state, both Rust targets, and the signing key.
2. Increase the patch version in `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock`. For example, `0.1.0` becomes `0.1.1`; you do not need to edit the version manually.
3. Run `npm run check:all`, then commit the version bump.
4. Build a universal app for Apple Silicon and Intel on this Mac, sign the update package, and verify its signature against the public key embedded in SonicDB.
5. Push the source commit to `mkakim95/sonicdb` on `main`.
6. Upload all install and update assets to a draft in `mkakim95/sonicdb-releases`, then publish it as the latest release. Only then can installed apps discover the new version.

A normal **`git push` does not publish an app update**. Use **`npm run release`** whenever you want to distribute a new build. Your Mac must remain awake and connected to the Internet while checks, the build and publication run. A failed check, build or source push stops publication.

The updater private key is stored in the ignored `.release-keys/updater.key`, with owner-only permissions; its public key is embedded in `src-tauri/tauri.conf.json`. **Back up the private key securely.** Existing installations trust that key, so do not generate a replacement for subsequent releases. Another Mac can use the backed-up file at the same path, or set `TAURI_SIGNING_PRIVATE_KEY` to its path/content and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` when the key is encrypted. Tauri update signing is separate from Apple's Developer ID signing; this workflow continues to support an ad-hoc app signature.

If a release stops, keep the existing version until you determine which stage failed:

| Failure | Recovery |
| --- | --- |
| Authentication, access or prerequisites fail before the version bump | Fix the reported issue, then run `npm run release` again. Use `gh auth login` if authentication needs to be restored. |
| Checks fail after the version bump | Fix the failure and commit the updated files, including the version files. Run `npm run release -- --resume` to check and build that version without another bump. |
| The build fails after the version commit | Fix the build, commit any source changes, then run `npm run release -- --resume`. |
| The build succeeds but push or upload fails | Restore connectivity/access and run `npm run release -- --publish`. This reuses the existing packages without rebuilding. |
| Source changes after the packages were built | Commit the intended source and use `npm run release -- --resume`; packages from another source commit cannot be published. |

The publisher verifies package checksums, the updater signature and the source commit before uploading. It can resume an unfinished draft and refuses to overwrite a published version. After a successful release, the next normal `npm run release` creates the next patch version.

For a local package without publishing, run `bash scripts/release-macos.sh` from a clean committed checkout. It writes the install DMG and ZIP with SHA-256 sidecars, `install.sh`, signed updater archive, `latest.json` and local build record to `src-tauri/target/sonicdb-release/v<version>/`. `bash scripts/release-macos.sh --publish` uses the checked release workflow for the current version.

## Distribution checks

Keep both repositories public. Build locally without Apple signing credentials. Review the licenses and third-party notices whenever dependencies change. The release script includes them before signing the bundle. Keep the existing updater key secure.

Before publication, test a clean installation and the workspace upgrade in an isolated environment. Compare the executable and notices across DMG, ZIP and updater. Check both architecture slices and both SHA-256 files. See the [rehearsal procedure](superpowers/plans/2027-01-01-free-distribution.md#task-6--rehearse-locally-and-verify-the-upgrade-path-c-d-f-g).

After publication, verify the eight public assets against the local release record, both platforms in the latest manifest and the in-app update path. Sync the [download repository README](distribution/releases-README.md) after checking for independent edits. Check the issue chooser without submitting reports. Only advertise a [Homebrew tap](distribution/homebrew.md) once verified. Review metered usage for both repositories. Keep downloads on GitHub Releases and avoid paid infrastructure.
