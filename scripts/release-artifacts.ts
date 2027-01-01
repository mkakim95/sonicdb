import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyUpdate } from "./verify-update.ts";

export const releaseRepository = "mkakim95/sonicdb-releases";
export const assetNames = [
  "SonicDB-macos-universal.zip",
  "SonicDB-macos-universal.zip.sha256",
  "SonicDB-macos-universal.dmg",
  "SonicDB-macos-universal.dmg.sha256",
  "install.sh",
  "SonicDB.app.tar.gz",
  "SonicDB.app.tar.gz.sig",
  "latest.json",
];
export const outputDirectory = (root: string, version: string) =>
  join(root, `src-tauri/target/sonicdb-release/v${version}`);
const hash = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

export function prepareArtifacts(
  root: string,
  version: string,
  commit: string,
) {
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw new Error("Invalid release version.");
  const out = outputDirectory(root, version);
  const signature = readFileSync(
    join(out, "SonicDB.app.tar.gz.sig"),
    "utf8",
  ).trim();
  if (!signature) throw new Error("The update signature is empty.");
  verifyPackage(root, out, signature);
  const changelog = join(root, "CHANGELOG.md");
  const section = existsSync(changelog)
    ? readFileSync(changelog, "utf8")
        .split(/^## /m)
        .slice(1)
        .find((entry) => entry.split(/\s/, 1)[0] === version)
    : undefined;
  const changes = section?.slice(section.indexOf("\n") + 1).trim();
  const platform = {
    signature,
    url: `https://github.com/${releaseRepository}/releases/download/v${version}/SonicDB.app.tar.gz`,
  };
  writeFileSync(
    join(out, "latest.json"),
    JSON.stringify(
      {
        version,
        notes:
          changes || `SonicDB ${version}. Built from source commit ${commit}.`,
        pub_date: new Date().toISOString(),
        platforms: { "darwin-aarch64": platform, "darwin-x86_64": platform },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(out, "release.json"),
    JSON.stringify(
      {
        version,
        sourceCommit: commit,
        files: Object.fromEntries(
          assetNames.map((name) => [name, hash(join(out, name))]),
        ),
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(out, "release-notes.md"),
    [
      changes,
      `Universal macOS build for Apple Silicon and Intel, from source commit ${commit}.

Open Updates in SonicDB to check for signed updates.

macOS may block this app because it is not notarized by Apple.

[Download the DMG](https://github.com/${releaseRepository}/releases/download/v${version}/SonicDB-macos-universal.dmg)

SHA-256 of SonicDB-macos-universal.dmg: ${hash(join(out, "SonicDB-macos-universal.dmg"))}

Install or update from Terminal:

\`\`\`sh
curl -fsSL https://github.com/${releaseRepository}/releases/latest/download/install.sh | bash
\`\`\`

SHA-256 of SonicDB-macos-universal.zip: ${hash(join(out, "SonicDB-macos-universal.zip"))}
`,
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
}

export function validateArtifacts(
  root: string,
  version: string,
  commit: string,
) {
  const out = outputDirectory(root, version);
  const record = JSON.parse(readFileSync(join(out, "release.json"), "utf8"));
  if (record.version !== version || record.sourceCommit !== commit)
    throw new Error(
      "Release artifacts do not match this source commit/version. Rebuild with npm run release -- --resume.",
    );
  for (const name of assetNames) {
    if (record.files?.[name] !== hash(join(out, name)))
      throw new Error(
        `Release artifact ${name} changed after the build. Rebuild before publishing.`,
      );
  }
  verifyPackage(
    root,
    out,
    readFileSync(join(out, "SonicDB.app.tar.gz.sig"), "utf8").trim(),
  );
  return out;
}

function verifyPackage(root: string, out: string, signature: string) {
  const config = JSON.parse(
    readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"),
  );
  verifyUpdate(
    readFileSync(join(out, "SonicDB.app.tar.gz")),
    signature,
    config.plugins.updater.pubkey,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [version, commit] = process.argv.slice(2);
  if (!version || !commit)
    throw new Error(
      "Usage: node scripts/release-artifacts.ts <version> <source-commit>",
    );
  prepareArtifacts(process.cwd(), version, commit);
}
