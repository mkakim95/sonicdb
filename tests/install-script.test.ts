import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = resolve("scripts/install.sh");
const archive = "SonicDB-macos-universal.zip";
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporary() {
  const directory = mkdtempSync(join(tmpdir(), "sonicdb-install-"));
  directories.push(directory);
  return directory;
}

/** A stand-in SonicDB.app: only what the installer reads. */
function fakeApp(parent: string, version: string, name = "SonicDB.app") {
  const contents = join(parent, name, "Contents");
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  writeFileSync(
    join(contents, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>sonicdb</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>
`,
  );
  writeFileSync(join(contents, "MacOS", "sonicdb"), "#!/bin/sh\n", {
    mode: 0o755,
  });
  return join(parent, name);
}

/** A release directory as GitHub serves it: the archive and its checksum. */
function release(version: string, options: { name?: string } = {}) {
  const work = temporary();
  const app = fakeApp(join(work, "build"), version, options.name);
  const directory = join(work, "release");
  mkdirSync(directory);
  const zipped = spawnSync("ditto", [
    "-c",
    "-k",
    "--keepParent",
    app,
    join(directory, archive),
  ]);
  expect(zipped.status).toBe(0);
  const hash = createHash("sha256")
    .update(readFileSync(join(directory, archive)))
    .digest("hex");
  writeFileSync(join(directory, `${archive}.sha256`), `${hash}  ${archive}\n`);
  return directory;
}

function installedVersion(installDir: string) {
  const result = spawnSync("/usr/libexec/PlistBuddy", [
    "-c",
    "Print :CFBundleShortVersionString",
    join(installDir, "SonicDB.app", "Contents", "Info.plist"),
  ]);
  return result.stdout.toString().trim();
}

function install(
  base: string,
  installDir: string,
  extra: Record<string, string> = {},
) {
  const home = temporary();
  const result = spawnSync("bash", [script], {
    env: {
      PATH: extra.PATH ?? process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      SONICDB_DOWNLOAD_BASE: `file://${base}`,
      SONICDB_INSTALL_DIR: installDir,
    },
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe.skipIf(process.platform !== "darwin")("install.sh", () => {
  it("installs the downloaded app and names its version", () => {
    const installDir = join(temporary(), "Applications");
    const result = install(release("1.2.3"), installDir);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(installedVersion(installDir)).toBe("1.2.3");
    expect(result.stdout).toContain("SonicDB 1.2.3 installed");
    expect(readdirSync(installDir)).toEqual(["SonicDB.app"]);
  });

  it("replaces an existing installation and leaves nothing else behind", () => {
    const installDir = temporary();
    const old = fakeApp(installDir, "1.0.0");
    writeFileSync(join(old, "Contents", "old-marker"), "old");
    const result = install(release("1.2.3"), installDir);
    expect(result.status).toBe(0);
    expect(installedVersion(installDir)).toBe("1.2.3");
    expect(existsSync(join(old, "Contents", "old-marker"))).toBe(false);
    expect(readdirSync(installDir)).toEqual(["SonicDB.app"]);
  });

  it("refuses an archive whose checksum does not match and keeps the installed app", () => {
    const base = release("1.2.3");
    writeFileSync(
      join(base, `${archive}.sha256`),
      `${"0".repeat(64)}  ${archive}\n`,
    );
    const installDir = temporary();
    fakeApp(installDir, "1.0.0");
    const result = install(base, installDir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/checksum/i);
    expect(installedVersion(installDir)).toBe("1.0.0");
    expect(readdirSync(installDir)).toEqual(["SonicDB.app"]);
  });

  it("refuses an archive that does not contain SonicDB.app", () => {
    const installDir = temporary();
    const result = install(release("1.2.3", { name: "Other.app" }), installDir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/SonicDB\.app/);
    expect(readdirSync(installDir)).toEqual([]);
  });

  it("explains a failed download", () => {
    const installDir = temporary();
    const result = install(temporary(), installDir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/download/i);
    expect(readdirSync(installDir)).toEqual([]);
  });

  it("does not replace SonicDB while it is running", () => {
    const shims = temporary();
    writeFileSync(join(shims, "pgrep"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    const installDir = temporary();
    fakeApp(installDir, "1.0.0");
    const result = install(release("1.2.3"), installDir, {
      PATH: `${shims}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/running/i);
    expect(installedVersion(installDir)).toBe("1.0.0");
  });
});

it("leaves the operating system's quarantine decision intact", () => {
  expect(readFileSync(script, "utf8")).not.toContain("com.apple.quarantine");
});
