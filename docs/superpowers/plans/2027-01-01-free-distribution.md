# SonicDB 0.1.7 — Free macOS Distribution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a new developer evaluate, install, use and report issues with SonicDB for free while keeping the maintainer's additional distribution costs at USD 0.

**Architecture:** Keep the source repository as the home for documentation and support. Serve downloads and signed updates from the existing public release repository. Package a DMG from the same sealed universal app as the ZIP and updater, and keep all feedback user-initiated.

**Tech Stack:** macOS, Node.js 24+, npm, Rust, Tauri 2, Vue 3, TypeScript, Vitest, Playwright WebKit, built-in macOS packaging tools and GitHub CLI.

**Spec:** [Free distribution for macOS](../specs/2027-01-01-free-distribution-design.md). Read the acceptance scenarios before starting.

## Global Constraints

- USD 0 in new charges, both one-time and recurring. No credit card, paid enrollment, paid runner, trial, cloud database, extra server, paid domain, private package feed or new service account. Use existing hardware and free local tools. No new runtime dependencies.
- English for UI, documentation, code comments, accessibility labels and tests. No real SQL, hosts, accounts, credentials, customer data, billing details or local paths in public examples or images.
- Keep `com.sonicdb.app`, the updater public key, current endpoint and both Darwin targets. No credential migration, key rotation, privacy changes or new IPC permissions.
- Separate local implementation from publication. Commit suggestions below are local checkpoints for the implementation phase. No push, public report, remote metadata change, legal grant or release is authorized by this plan.
- The plan targets the next patch after 0.1.6. Recheck the live version before shipping. The [SQL Productivity plan](2026-12-13-sql-productivity.md) is historical. Preserve it.

## Review Focus

1. A company wants to use SonicDB internally. The license must explicitly support the owner's intent and accompany the binary. Task 1.
2. A downloaded app is blocked on a managed Mac. Show the limitation and a reviewed source path without weakening system settings. Tasks 2 and 6.
3. A resumable draft contains an altered DMG or checksum. Reject it before pushing or publishing. Task 2.
4. Clipboard access fails while a private SQL tab is open. Show the public address without reading or sending user data. Task 3.
5. Test connection succeeds but the first tab is unbound. Show exactly how to select the saved profile and run a safe query. Tasks 4 and 6.

## File map

| Area | Files and responsibilities |
| --- | --- |
| Terms | `LICENSE` and `THIRD_PARTY_NOTICES.md` at the root, included in the app by `scripts/release-macos.sh` |
| Installer | `scripts/install.sh`, `scripts/release-macos.sh`, `scripts/release-artifacts.ts`, `tests/install-script.test.ts`, `tests/release.test.ts` |
| Feedback | `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/ISSUE_TEMPLATE/feature_request.yml`, `src/components/SettingsDialog.vue`, `tests/ui/settings.spec.ts` |
| Reader docs | `README.md`, `docs/quick-start.md`, `docs/install.md`, `docs/user-guide.md`, `docs/development.md`, `docs/releasing.md`, `docs/screenshots/` |
| Cross-repository handoff | `docs/distribution/releases-README.md` and `docs/distribution/homebrew.md` in source, `README.md` and optionally `Casks/sonicdb.rb` in `mkakim95/sonicdb-releases` |
| Acceptance | `CHANGELOG.md`, `docs/tasks/0.1.7.md`, existing release, installer, workspace and update tests |

## Task 1 — Establish terms and a zero-cost baseline (A, G)

**Inputs:** the checkout and both public repositories. **Output:** confirmed terms, audited notices and a baseline in `docs/tasks/0.1.7.md`. No release changes yet.

- [ ] Record the baseline before editing. Check the source listed by the release body, because a release repository tag identifies a different repository. At planning time the published source is `02e2da89aea73f3ab59cb7d8d8cd3aa04a27ab78` and the working baseline is `c79efb0`.

```sh
git status --short --branch
git log -1 --oneline
node -p 'require("./package.json").version'
gh release view --repo mkakim95/sonicdb-releases --json tagName,body,assets
for repo in mkakim95/sonicdb mkakim95/sonicdb-releases; do
  gh repo view "$repo" --json visibility,hasIssuesEnabled,licenseInfo
  gh api "repos/$repo/actions/workflows" --jq .total_count
done
test -s LICENSE && test -s THIRD_PARTY_NOTICES.md
```

- [ ] Expect public repositories, six v0.1.6 assets, zero workflows and a failing final check. Inventory direct and transitive dependencies for both Mac architectures, bundled fonts, icons, CA bundles and vendored content. Check upstream license files for required texts. Retain attribution and applicable source offers. Treat missing terms as unresolved.

```sh
npm ls --all --omit=dev
for arch in aarch64 x86_64; do
  cargo tree --manifest-path src-tauri/Cargo.toml --locked --target "$arch-apple-darwin" -e normal -f '{p} {l}'
done
git shortlog -sn HEAD
git ls-files src/assets src-tauri/icons src-tauri/resources public
```

- [ ] Establish ownership and obtain the owner's choice before applying a license. Proposed MIT allows others to use, modify, distribute and sell copies. Free use at work and a ban on resale are distinct decisions. If ownership or terms are unresolved, continue the independent work and hold the public licensing claims and release.
- [ ] For approved MIT terms, use the [unmodified MIT text](https://choosealicense.com/licenses/mit/) with confirmed copyright holder and years. Record third-party names, versions, sources, applicable notices and full required license text in `THIRD_PARTY_NOTICES.md`. Keep npm's `private: true`. No registry publishing.
- [ ] Repeat the file check and review the permission notice, attribution and warranty text. Record the approved license, baseline and pass/fail status, excluding any account or billing data. Commit locally with `docs: document SonicDB distribution terms and third-party notices`.

## Task 2 — Add the DMG without changing the updater (A, C, F, G)

**Inputs:** Task 1 notices and the Mac bundle produced by `scripts/release-macos.sh`. **Output:** eight public assets. `release.json` stays local. `scripts/release.ts` already consumes `assetNames` for draft creation and resumption.

- [ ] Add these cases in `tests/release.test.ts` alongside the existing `fixture`, `artifacts` and `runner` helpers. Use fixture keys only.

```ts
it.each(["SonicDB-macos-universal.dmg", "SonicDB-macos-universal.dmg.sha256"])(
  "checks %s before publishing a resumed build", (name) => {
    const root = fixture();
    writeVersions(root, "0.1.1");
    const out = artifacts(root, "0.1.1");
    expect(assetNames).toContain(name);
    const notes = readFileSync(join(out, "release-notes.md"), "utf8");
    expect(notes).toContain("SonicDB-macos-universal.dmg");
    expect(notes).toContain("not notarized");
    writeFileSync(join(out, name), "changed");
    const { run, calls } = runner(root);
    expect(() => runRelease({root, run, platform: "darwin", env: {}, mode: "publish"}))
      .toThrow(/changed/);
    expect(calls.some(c => /^git push|^gh release (create|upload|edit)/.test(c))).toBe(false);
  });
```

- [ ] Add `expect(calls[index("gh release create")]).toContain("SonicDB-macos-universal.dmg.sha256")` in the complete-draft test. In `tests/install-script.test.ts` add the regression below. Run `npm test -- tests/release.test.ts tests/install-script.test.ts` and confirm missing DMG and quarantine handling fail independently.

```ts
it("leaves the operating system's quarantine decision intact", () => {
  expect(readFileSync(script, "utf8")).not.toContain("com.apple.quarantine");
});
```

- [ ] Remove the quarantine removal command and its explanatory comment in `scripts/install.sh`. Keep ZIP checksum verification, running-app detection, same-volume replacement and restoration on failure. Keep the supported Terminal path. Do not recommend it as a workaround for a blocked app.
- [ ] In `scripts/release-macos.sh` copy both notices before the existing ad-hoc signing step. Reject accidental external signing configuration before building this distribution so a signed bundle is never modified after sealing. Use the existing local signing tools and key. Do not print the environment.

```sh
# Before the Tauri build
[ -z "${APPLE_SIGNING_IDENTITY:-}" ] || fail "Use the local ad-hoc distribution configuration."
# After checking the built version and before codesign
mkdir -p "$APP/Contents/Resources"
cp LICENSE THIRD_PARTY_NOTICES.md "$APP/Contents/Resources/"
```

- [ ] After `codesign --verify` and `mkdir -p "$OUT"`, package that same app without rebuilding. Keep temporary cleanup scoped to this subshell. Verify the image before generating its checksum.

```sh
(
  work="$(mktemp -d "$OUT/dmg.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  dmg="SonicDB-macos-universal.dmg"
  mkdir "$work/image"
  ditto "$APP" "$work/image/SonicDB.app"
  ln -s /Applications "$work/image/Applications"
  hdiutil create -quiet -volname SonicDB -srcfolder "$work/image" -format UDZO "$work/$dmg"
  hdiutil verify "$work/$dmg"
  mv -f "$work/$dmg" "$OUT/$dmg"
  (cd "$OUT" && shasum -a 256 "$dmg" > "$dmg.sha256")
)
```

- [ ] In `scripts/release-artifacts.ts` append both DMG filenames to `assetNames`. Keep ZIP, ZIP checksum, installer, updater archive, signature and manifest. In `prepareArtifacts` insert the following entries in the release notes array before the Terminal instructions. Replace the stale top-right location with “Open Updates in SonicDB.” Keep `latest.json` pointed at the signed TAR archive.

```ts
"macOS may block this app because it is not notarized by Apple.",
`[Download the DMG](https://github.com/${releaseRepository}/releases/download/v${version}/SonicDB-macos-universal.dmg)`,
`SHA-256 of SonicDB-macos-universal.dmg: ${hash(join(out, "SonicDB-macos-universal.dmg"))}`,
```

- [ ] Repeat the targeted tests. Verify the two original Darwin assertions and wrong-key rejection remain green. Independently check both checksums in Task 6 to catch a bad sidecar generated before recording hashes. Local commit message: `build: distribute the same sealed Mac app as DMG, ZIP and signed update`.

## Task 3 — Provide feedback without collecting user data (E)

**Files:** the two issue forms, `src/components/SettingsDialog.vue` and `tests/ui/settings.spec.ts`. **Inputs:** existing `openFromFooter(page)` and `settings(page)` helpers, version from `package.json`. **Output:** one public destination, `https://github.com/mkakim95/sonicdb/issues/new/choose`.

- [ ] Add the following WebKit test to the current settings suite. Run `npx playwright test tests/ui/settings.spec.ts --project=webkit` and confirm the new control is absent.

```ts
for (const denied of [false, true]) {
  test(`support link remains public and usable with clipboard denied=${denied}`, async ({page}) => {
    await page.addInitScript((blocked) => {
      Object.defineProperty(navigator, "clipboard", {value: {
        writeText: async (text: string) => {
          if (blocked) throw new Error("Denied");
          document.body.dataset.copied = text;
        }
      }});
    }, denied);
    await page.goto("/");
    await page.getByRole("textbox", {name:"SQL editor"}).fill("SELECT 'private-fixture'");
    await openFromFooter(page);
    const dialog = settings(page);
    const address = "https://github.com/mkakim95/sonicdb/issues/new/choose";
    await dialog.getByRole("button", {name:"Copy issue link"}).click();
    await expect(dialog.getByText(address, {exact:true})).toBeVisible();
    if (denied) {
      await expect(dialog.getByText("Select and copy the link above.")).toBeVisible();
    } else {
      await expect(page.locator("body")).toHaveAttribute("data-copied", address);
    }
  });
}
```

- [ ] Add `import { version } from "../../package.json"` to the settings script. Use the existing `ref` import. Follow `EditBar.vue` for a plain text clipboard write triggered directly by a click. Clear `supportStatus` in the dialog open path.

```ts
const issueUrl = "https://github.com/mkakim95/sonicdb/issues/new/choose";
const supportStatus = ref("");
async function copyIssueUrl() {
  try {
    await navigator.clipboard.writeText(issueUrl);
    supportStatus.value = "Link copied.";
  } catch {
    supportStatus.value = "Select and copy the link above.";
  }
}
```

- [ ] Add a fieldset after SQL drafts. Allow text selection and wrapping at the minimum window size.

```html
<fieldset class="settings-group" :disabled="finishing || confirming">
  <legend>Help and feedback</legend>
  <p>SonicDB {{ version }}</p>
  <p>Report a bug or request a feature on GitHub. Issues are public.</p>
  <p style="user-select: text; overflow-wrap: anywhere">{{ issueUrl }}</p>
  <button type="button" class="secondary-button" @click="copyIssueUrl">Copy issue link</button>
  <p role="status">{{ supportStatus }}</p>
</fieldset>
```

- [ ] Create the bug form below using [GitHub's issue form syntax](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms). For the feature form use `name: Request a feature`, `description: Suggest a workflow improvement.` and replace the two inputs with required textareas labeled `What are you trying to do?` and `What would help?`. Keep the warning in both.

```yaml
name: Report a bug
description: Describe a reproducible problem.
body:
  - type: markdown
    attributes:
      value: Issues are public. Use fictional examples. Remove SQL, results, credentials, hostnames and local paths.
  - type: input
    attributes:
      label: SonicDB version, macOS version and database engine
    validations:
      required: true
  - type: textarea
    attributes:
      label: Steps, expected behavior and actual behavior
    validations:
      required: true
```

- [ ] Run the settings suite again. Check the private-tab scenario on a disposable profile with fictional text, including offline operation, failed clipboard access, keyboard navigation and Done at 900 × 600. Ensure no browser opens or report is submitted. Parse each form locally with `ruby -ryaml -e 'ARGV.each { |p| YAML.load_file(p).fetch("body") }' .github/ISSUE_TEMPLATE/*.yml`. Local commit message: `feat: add opt-in GitHub feedback and issue forms`.

## Task 4 — Show a first working query and three real views (B, D)

**Files:** `docs/quick-start.md` and `docs/screenshots/{workbench,relationships,explain}.png`. **Output:** safe examples for both entry points. Use a disposable macOS user with a fresh workspace, no saved credentials and only a throwaway local PostgreSQL database. No cloud fixtures.

- [ ] Follow the current README from an empty profile. Record where a new user must leave the install instructions to run a query. Check that `test -s docs/quick-start.md` fails before adding the guide.
- [ ] Document the shortest safe path. Open **Add connection**, select PostgreSQL, fill host, port, user and database. Use an existing test server or the disposable database. Keep certificate and hostname verification on. Mention the explicit local-only SSL exception for an intentionally plaintext loopback fixture. Never retry remotely with weaker TLS.
- [ ] Explain **Test connection** → **Save connection** → **Select connection** in the tab toolbar → choose the saved profile and database → verify the target → paste the following standalone query → **⌘Enter**. Test connection runs its own probe. It leaves the tab unbound.

```sql
SELECT 1 AS id, 'Ada' AS name
UNION ALL SELECT 2, 'Lin'
ORDER BY id;
```

- [ ] Verify two rows in order. Include a short note on ordinary draft recovery and history, **New private SQL tab**, Keychain and **Read-only connection**. Add a ClickHouse HTTP(S) note distinguishing 8443 from native TCP. Link to the detailed guide for Redshift, SSH and AWS.
- [ ] For images only, run the following setup once in the empty disposable PostgreSQL database. Do not include schema creation in the beginner exercise.

```sql
CREATE TABLE customers (id integer PRIMARY KEY, name text NOT NULL);
CREATE TABLE orders (id integer PRIMARY KEY, customer_id integer REFERENCES customers, total numeric(10,2));
INSERT INTO customers VALUES (1, 'Ada'), (2, 'Lin');
INSERT INTO orders VALUES (101, 1, 45.20), (102, 2, 19.50);
SELECT o.id, c.name, o.total FROM orders o
JOIN customers c ON c.id = o.customer_id ORDER BY o.id;
```

- [ ] Refresh metadata. Capture the workbench with the selected JOIN and results, the **ER Diagram** from `orders` and the graphical PostgreSQL plan from the JOIN using the plan-only action. Capture the app window only. Inspect at README width and full resolution for readable text, unrelated windows, usernames, URLs and secrets. Provide descriptive English alt text.
- [ ] Check the three files with `sips -g pixelWidth -g pixelHeight docs/screenshots/*.png`. Confirm the guide works without creating tables or needing administrator privileges. Local commit message: `docs: show the first query and real workbench views`.

## Task 5 — Align the source and download pages (B, C, E, G)

**Inputs:** Task 1 terms, Task 3 issue chooser and Task 4 images. **Output:** one user-facing README and one short release-repository mirror. Change only the local source checkout in this task.

- [ ] Establish the old word count with `wc -w README.md` and read the current [download page](https://github.com/mkakim95/sonicdb-releases). Check for the stale private-source claim, missing Redshift, three-file list and Terminal-only update instructions.
- [ ] Move **Install** and **Update an installed app** to `docs/install.md`, **Publish from your Mac** to `docs/releasing.md`, development, checks, live tests and architecture index to `docs/development.md`, and **Editor** through **Language** to `docs/user-guide.md`. Preserve all existing technical details, fix relative links in moved sections and update inbound references. Correct old update button placement and retain the uninstall and Keychain instructions.
- [ ] Use this opening for the source README, followed by the three images, Quick Start, supported platforms, privacy and support. Target 500 words or fewer. Link to the license only after approval. Include a changelog, developer guide, release guide and issue chooser link.

```md
# SonicDB

A free desktop SQL workbench for PostgreSQL, ClickHouse and Amazon Redshift on macOS.
Supports Apple Silicon and Intel. No SonicDB account is required.

SonicDB is not notarized by Apple. macOS or your organization may block it.
[Installation options](docs/install.md) · [Latest release](https://github.com/mkakim95/sonicdb-releases/releases/latest) · [First query](docs/quick-start.md)
```

- [ ] In `docs/install.md` document direct DMG download, checksum verification in the download directory, drag to Applications, launch from the installed copy, the existing ZIP and inspectable script option, and `npm ci && npm run build:desktop` with prerequisites for a reviewed source build. Describe the DMG as available from 0.1.7 onward. Link to the latest release page until published. Distinguish a checksum from verified publisher identity and signed in-app updates. Never promise warning-free launch. If blocked, respect device policy.

```sh
shasum -a 256 -c SonicDB-macos-universal.dmg.sha256
```

- [ ] Draft `docs/distribution/releases-README.md` with absolute links to source, license, install, Quick Start, changelog and feedback in `mkakim95/sonicdb`. Include the security limitation, current universal architectures, update and uninstall instructions. Describe roles of installer assets versus updater files without a fixed file count. Use release-specific links only in versioned notes.
- [ ] Check local Markdown references and the README size from the source root. Review heading fragments in rendered Markdown. Search for incoming references with `git grep -n 'README.md#' -- '*.md'`. Verify each old section has a destination and no public document advertises an unpublished package.

```sh
python3 - <<'PY'
from pathlib import Path
import re
root = Path('README.md')
assert len(root.read_text().split()) <= 500
for path in [root, *Path('docs').glob('*.md'), Path('docs/distribution/releases-README.md')]:
    for link in re.findall(r'\]\(([^)\s]+)\)', path.read_text()):
        name = link.split('#')[0]
        if name and '://' not in name and not name.startswith('mailto:'):
            assert (path.parent / name).exists(), (path, name)
PY
```

- [ ] Local commit message: `docs: separate installation, user and maintainer guides`.

## Task 6 — Rehearse locally and verify the upgrade path (C, D, F, G)

**Inputs:** completed Tasks 1–5, source at `02e2da8` and current release tooling. **Outputs:** local verification record, versioned changelog and installation checklist in `docs/releasing.md`. No publication.

- [ ] Add `## 0.1.7` above 0.1.6 in `CHANGELOG.md` with the additions actually delivered, the macOS trust limitation, upgrade precautions from 0.1.6, the unchanged signed update flow and links to support. Avoid promising Homebrew until tested. Stage these notes locally before the rehearsal.
- [ ] Format only the changed files, run the focused checks, then run the full local checks. Investigate failures. Do not enable billed CI or start a paid service.

```sh
npx prettier --write src/components/SettingsDialog.vue tests/ui/settings.spec.ts scripts/release-artifacts.ts tests/release.test.ts tests/install-script.test.ts
npm test -- tests/install-script.test.ts tests/release.test.ts tests/updates.test.ts
npx playwright test tests/ui/settings.spec.ts tests/ui/updates.spec.ts --project=webkit
npm run check:all
git diff --check
```

- [ ] Make a clean local checkpoint of the intended files. Rehearse in a disposable clone to preserve all released files, the original working tree and its version. The following commands are for an implementation checkout still on 0.1.6. Use an existing trusted local signing key by path only. Do not copy, generate or upload production private keys. Never run `npm run release` during rehearsal.

```sh
set -eu
root="$PWD"
test -z "$(git status --porcelain)"
test "$(node -p 'require("./package.json").version')" = 0.1.6
tmp="$(mktemp -d)"
mkdir "$tmp/base"
git archive 02e2da8 | tar -xf - -C "$tmp/base"
(cd "$tmp/base" && npm ci && npm run build)
git clone --quiet --no-hardlinks "$root" "$tmp/candidate"
(
  cd "$tmp/candidate"
  git remote remove origin
  npm ci
  node --input-type=module -e 'import {writeVersions} from "./scripts/release.ts"; writeVersions(process.cwd(),"0.1.7")'
  git add package.json package-lock.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock
  git commit -m "Local packaging rehearsal for 0.1.7"
  TAURI_SIGNING_PRIVATE_KEY="$root/.release-keys/updater.key" bash scripts/release-macos.sh
  node scripts/test-workspace-upgrade.mjs "$tmp/base/dist" dist
)
out="$tmp/candidate/src-tauri/target/sonicdb-release/v0.1.7"
(cd "$out" && shasum -a 256 -c SonicDB-macos-universal.zip.sha256 && shasum -a 256 -c SonicDB-macos-universal.dmg.sha256)
SONICDB_DOWNLOAD_BASE="file://$out" SONICDB_INSTALL_DIR="$tmp/apps" bash "$out/install.sh"
```

- [ ] Verify the mounted app, installed ZIP and updater contents. Use the same temporary directory. Confirm matching executables, both CPU slices, embedded notices and valid ad-hoc signatures. Detach on failure. Check the generated manifest uses v0.1.7 for both architectures and contains no local paths.

```sh
(
  set -eu
  mkdir "$tmp/mount" "$tmp/update"
  tar -xzf "$out/SonicDB.app.tar.gz" -C "$tmp/update"
  hdiutil attach -readonly -nobrowse -mountpoint "$tmp/mount" "$out/SonicDB-macos-universal.dmg"
  trap 'hdiutil detach "$tmp/mount"' EXIT
  for dir in "$tmp/mount" "$tmp/apps" "$tmp/update"; do
    app="$dir/SonicDB.app"
    codesign --verify --strict "$app"
    for arch in arm64 x86_64; do
      lipo "$app/Contents/MacOS/sonicdb" -verify_arch "$arch"
    done
    test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")" = 0.1.7
    cmp LICENSE "$app/Contents/Resources/LICENSE"
    cmp THIRD_PARTY_NOTICES.md "$app/Contents/Resources/THIRD_PARTY_NOTICES.md"
    cmp "$tmp/apps/SonicDB.app/Contents/MacOS/sonicdb" "$app/Contents/MacOS/sonicdb"
  done
)
```

- [ ] On a disposable Mac account, try a browser download from a loopback-only file server serving just the rehearsal DMG and its checksum. Use the commands below in the rehearsal shell. Stop the server with Control+C. Record quarantine status, what macOS actually displays and whether the app opens from the installed copy. A loopback download can behave differently from a GitHub download. Test the source build path if blocked. No security overrides. Walk through Task 4. Confirm ordinary draft recovery and private SQL exclusion in the workspace test. The WebKit upgrade test does not exercise a native update.

```sh
mkdir "$tmp/download"
cp "$out/SonicDB-macos-universal.dmg" "$out/SonicDB-macos-universal.dmg.sha256" "$tmp/download/"
python3 -m http.server 17817 --bind 127.0.0.1 --directory "$tmp/download"
```
- [ ] Record tested macOS and CPU, checks, limitations, costs and pending native verification in `docs/tasks/0.1.7.md`. Report an untested architecture explicitly even if both slices exist. Remove only the temporary rehearsal files after inspection. Commit locally with `docs: record 0.1.7 acceptance and release instructions`. **Stop here for a local implementation.**

## Task 7 — Publish only under a separate release request (A–G)

**Inputs:** approved license, clean checked main at 0.1.6 and release evidence. **Output:** public v0.1.7, accurate listings and verified installation. No store submission or paid fallback.

- [ ] Recheck the latest stable version, clean tree, version agreement, public visibility, absence of new workflows and local checks. If a newer release exists, reconcile scope first. Confirm the changelog matches the candidate. Only the established `npm run release` command should bump the real version. It commits, pushes and publishes. Never run it merely to validate the plan.
- [ ] After authorization, run `npm run release` from the real clean main checkout. If interrupted after the bump, resolve the stage using `docs/releasing.md`. Use `--resume` only on a committed bumped version needing rebuild, `--publish` only for a verified matching build. Never replace an already public tag or publish the rehearsal output.
- [ ] Check remote contents against the actual local build. Use anonymous downloads in a fresh folder and verify both the ZIP and DMG. Match the source revision in release notes and local `release.json` to the published source commit. Check that the public `latest.json` points both architectures to the same signed update.

```sh
set -eu
repo=mkakim95/sonicdb-releases
test "$(gh release view --repo "$repo" --json tagName --jq .tagName)" = v0.1.7
gh release view v0.1.7 --repo "$repo" --json assets,body,isDraft,isPrerelease
verify="$(mktemp -d)"
out="$PWD/src-tauri/target/sonicdb-release/v0.1.7"
for file in SonicDB-macos-universal.{zip,zip.sha256,dmg,dmg.sha256} install.sh SonicDB.app.tar.gz SonicDB.app.tar.gz.sig latest.json; do
  curl -fsSL "https://github.com/$repo/releases/download/v0.1.7/$file" -o "$verify/$file" && cmp "$out/$file" "$verify/$file" || exit 1
done
(cd "$verify" && shasum -a 256 -c SonicDB-macos-universal.{zip,dmg}.sha256)
curl -fsSL "https://github.com/$repo/releases/latest/download/latest.json" -o "$verify/current.json"
cmp "$verify/current.json" "$verify/latest.json"
```

- [ ] Verify a real 0.1.6 → 0.1.7 in-app update in an isolated Mac account with synthetic profiles, one regular draft and a private marker. Save or close intentionally, reopen, check version, profile and ordinary draft, and ensure the private marker is absent. Verify browser DMG installation on a fresh profile. If a published build fails, warn users, retain the previous release and prepare a fixed forward patch. Never silently downgrade profile data.
- [ ] For authorized GitHub listing changes, sync `docs/distribution/releases-README.md` to the other repository after reviewing the destination diff. Set the source description to “Free macOS SQL workbench for PostgreSQL, ClickHouse and Amazon Redshift” and topics to `postgresql`, `clickhouse`, `redshift`, `sql-client`, `macos` and `tauri`. Keep unrelated metadata. Check both pages signed out and preview issue forms without submitting. Keep bug intake in the source repository.
- [ ] Record evidence from both repositories under [GitHub metered usage](https://github.com/settings/billing/usage), filtering separately on `repo:mkakim95/sonicdb` and `repo:mkakim95/sonicdb-releases`. Review **Billed amount** after reporting catches up. Expect zero. If there is a charge, investigate it before expanding distribution. Do not publish private billing information.

### Optional Homebrew path (C, G)

- [ ] Document a zero-fee [custom tap](https://docs.brew.sh/Taps) in `docs/distribution/homebrew.md`. Use the existing releases repository via its explicit Git URL. No official Homebrew catalog submission. Prepare `Casks/sonicdb.rb` locally only after verifying the public asset. Run in Bash with the verified `$verify` directory from Task 7. Generate the checksum from the downloaded DMG.

```sh
mkdir -p "$verify/Casks"
digest="$(shasum -a 256 "$verify/SonicDB-macos-universal.dmg" | awk '{print $1}')"
cat > "$verify/Casks/sonicdb.rb" <<RUBY
cask "sonicdb" do
  version "0.1.7"
  sha256 "$digest"
  url "https://github.com/mkakim95/sonicdb-releases/releases/download/v#{version}/SonicDB-macos-universal.dmg"
  name "SonicDB"
  desc "SQL workbench for PostgreSQL, ClickHouse and Amazon Redshift"
  homepage "https://github.com/mkakim95/sonicdb"
  auto_updates true
  app "SonicDB.app"
end
RUBY
ruby -c "$verify/Casks/sonicdb.rb"
```

- [ ] In a disposable Homebrew environment, stage the file in a local Git tap, test installation, launch, in-app update behavior and uninstall without deleting data. If the machine blocks the build or the cask is incompatible, record the result and omit that channel. Do not weaken Gatekeeper. Do not claim the cask was tested before a successful launch.
- [ ] Only when requested and validated, publish the reviewed cask to the releases repository. Verify `brew tap mkakim95/sonicdb https://github.com/mkakim95/sonicdb-releases.git` and `brew install --cask mkakim95/sonicdb/sonicdb` on a clean environment before advertising. For each future release refresh the version and SHA-256 together after the immutable asset is live. Omit the installation claim if verification fails.

## Completion record

Keep one row per scenario A–G in `docs/tasks/0.1.7.md` with the observed outcome, test command or manual steps, platform and evidence. Distinguish local acceptance, published verification and optional Homebrew status. The release meets the budget only when core workflows work without a paid enrollment, paid hosting or billed automation. Recheck provider terms before changing channels.
