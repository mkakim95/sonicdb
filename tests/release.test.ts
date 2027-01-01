import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  nextVersion,
  runRelease,
  writeVersions,
  type ReleaseRunner,
} from "../scripts/release.ts";
import {
  prepareArtifacts,
  validateArtifacts,
  assetNames,
} from "../scripts/release-artifacts.ts";

const directories: string[] = [];
const keys = new Map<string, { privateKey: KeyObject; id: Buffer }>();
afterEach(() =>
  directories
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true })),
);
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sonicdb-release-"));
  directories.push(root);
  const pair = generateKeyPairSync("ed25519");
  const id = randomBytes(8);
  keys.set(root, { privateKey: pair.privateKey, id });
  const rawPublic = pair.publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-32);
  const pubkey = Buffer.from(
    `untrusted comment: test key\n${Buffer.concat([Buffer.from("Ed"), id, rawPublic]).toString("base64")}\n`,
  ).toString("base64");
  mkdirSync(join(root, "src-tauri"));
  mkdirSync(join(root, ".release-keys"));
  writeFileSync(join(root, ".release-keys/updater.key"), "local secret");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ version: "0.1.0" }),
  );
  writeFileSync(
    join(root, "package-lock.json"),
    JSON.stringify({
      version: "0.1.0",
      packages: { "": { version: "0.1.0" }, dependency: { version: "9.0.0" } },
    }),
  );
  writeFileSync(
    join(root, "src-tauri/tauri.conf.json"),
    JSON.stringify({
      version: "0.1.0",
      plugins: { updater: { pubkey } },
    }),
  );
  writeFileSync(
    join(root, "src-tauri/Cargo.toml"),
    '[package]\nname = "sonicdb"\nversion = "0.1.0"\n\n[dependencies]\nother = "1"\n',
  );
  writeFileSync(
    join(root, "src-tauri/Cargo.lock"),
    'version = 4\n\n[[package]]\nname = "other"\nversion = "1.0.0"\n\n[[package]]\nname = "sonicdb"\nversion = "0.1.0"\n',
  );
  return root;
}
function artifacts(root: string, version: string, commit = "source-sha") {
  const out = join(root, `src-tauri/target/sonicdb-release/v${version}`);
  mkdirSync(out, { recursive: true });
  for (const name of assetNames.filter((name) => name !== "latest.json"))
    writeFileSync(
      join(out, name),
      name.endsWith(".sig") ? "signed-package" : "binary fixture",
    );
  const key = keys.get(root)!;
  const digest = createHash("blake2b512")
    .update(readFileSync(join(out, "SonicDB.app.tar.gz")))
    .digest();
  const signature = sign(null, digest, key.privateKey);
  const comment = "timestamp:12345";
  const trusted = sign(
    null,
    Buffer.concat([signature, Buffer.from(comment)]),
    key.privateKey,
  );
  const encoded = Buffer.from(
    `untrusted comment: test signature\n${Buffer.concat([Buffer.from("ED"), key.id, signature]).toString("base64")}\ntrusted comment: ${comment}\n${trusted.toString("base64")}\n`,
  ).toString("base64");
  writeFileSync(join(out, "SonicDB.app.tar.gz.sig"), encoded);
  prepareArtifacts(root, version, commit);
  return out;
}
function runner(root: string, failAt = "") {
  const calls: string[] = [];
  const run: ReleaseRunner = (file, args) => {
    const command = [file, ...args].join(" ");
    calls.push(command);
    if (failAt && command.includes(failAt))
      throw new Error("simulated failure");
    if (command === "git branch --show-current") return "main";
    if (command === "git remote get-url origin")
      return "https://github.com/mkakim95/sonicdb.git";
    if (command === "git rev-parse HEAD") return "source-sha";
    if (command.startsWith("gh api")) return "true";
    if (command.startsWith("gh release list"))
      return '[{"tagName":"v0.1.0","isDraft":false}]';
    if (command === "rustup target list --installed")
      return "aarch64-apple-darwin\nx86_64-apple-darwin";
    if (command === "bash scripts/release-macos.sh") {
      const version = JSON.parse(
        readFileSync(join(root, "package.json"), "utf8"),
      ).version;
      artifacts(root, version);
    }
    return "";
  };
  return { run, calls };
}

describe("local release workflow", () => {
  it.each([
    "SonicDB-macos-universal.dmg",
    "SonicDB-macos-universal.dmg.sha256",
  ])("checks %s before publishing a resumed build", (name) => {
    const root = fixture();
    writeVersions(root, "0.1.1");
    const out = artifacts(root, "0.1.1");
    expect(assetNames).toContain(name);
    const notes = readFileSync(join(out, "release-notes.md"), "utf8");
    expect(notes).toContain("SonicDB-macos-universal.dmg");
    expect(notes).toContain("not notarized");
    writeFileSync(join(out, name), "changed");
    const { run, calls } = runner(root);
    expect(() =>
      runRelease({ root, run, platform: "darwin", env: {}, mode: "publish" }),
    ).toThrow(/changed/);
    expect(
      calls.some((c) => /^git push|^gh release (create|upload|edit)/.test(c)),
    ).toBe(false);
  });
  it("updates all five version files without changing dependency versions", () => {
    const root = fixture();
    expect(nextVersion("0.1.9")).toBe("0.1.10");
    writeVersions(root, "0.1.10");
    expect(
      JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
    ).toBe("0.1.10");
    const lock = JSON.parse(
      readFileSync(join(root, "package-lock.json"), "utf8"),
    );
    expect(lock.packages[""].version).toBe("0.1.10");
    expect(lock.packages.dependency.version).toBe("9.0.0");
    expect(readFileSync(join(root, "src-tauri/Cargo.lock"), "utf8")).toContain(
      'name = "sonicdb"\nversion = "0.1.10"',
    );
    expect(readFileSync(join(root, "src-tauri/Cargo.lock"), "utf8")).toContain(
      'name = "other"\nversion = "1.0.0"',
    );
    expect(() => nextVersion("0.1.0-beta.1")).toThrow();
  });

  it("checks and builds locally before pushing, then publishes a complete draft", () => {
    const root = fixture();
    const { run, calls } = runner(root);
    runRelease({ root, run, platform: "darwin", env: {}, mode: "release" });
    const index = (prefix: string) =>
      calls.findIndex((command) => command.startsWith(prefix));
    expect(index("npm run check:all")).toBeLessThan(index("git commit"));
    expect(index("git commit")).toBeLessThan(
      index("bash scripts/release-macos.sh"),
    );
    expect(index("bash scripts/release-macos.sh")).toBeLessThan(
      index("git push"),
    );
    expect(index("git push")).toBeLessThan(index("gh release create"));
    expect(calls[index("gh release create")]).toContain("--draft");
    expect(calls[index("gh release create")]).toContain("latest.json");
    expect(calls[index("gh release create")]).toContain(
      "SonicDB-macos-universal.dmg.sha256",
    );
    expect(calls.at(-1)).toContain("--draft=false --latest");
  });

  it.each(["npm run check:all", "bash scripts/release-macos.sh", "git push"])(
    "does not publish when %s fails",
    (failure) => {
      const root = fixture();
      const { run, calls } = runner(root, failure);
      expect(() =>
        runRelease({ root, run, platform: "darwin", env: {}, mode: "release" }),
      ).toThrow("simulated failure");
      expect(
        calls.some((command) => command.startsWith("gh release create")),
      ).toBe(false);
    },
  );

  it("fails before changing versions when GitHub authentication is unavailable", () => {
    const root = fixture();
    const { run } = runner(root, "gh auth status");
    expect(() =>
      runRelease({ root, run, platform: "darwin", env: {}, mode: "release" }),
    ).toThrow();
    expect(
      JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
    ).toBe("0.1.0");
  });

  it("resumes the current version without another bump and rejects altered artifacts", () => {
    const root = fixture();
    writeVersions(root, "0.1.1");
    const { run, calls } = runner(root);
    runRelease({ root, run, platform: "darwin", env: {}, mode: "resume" });
    expect(calls.some((command) => command.startsWith("git commit"))).toBe(
      false,
    );
    const out = join(root, "src-tauri/target/sonicdb-release/v0.1.1");
    writeFileSync(join(out, "SonicDB.app.tar.gz"), "changed after signing");
    expect(() => validateArtifacts(root, "0.1.1", "source-sha")).toThrow(
      /changed/,
    );
  });

  it("includes only the matching changelog section in the app and download page", () => {
    const root = fixture();
    writeFileSync(
      join(root, "CHANGELOG.md"),
      "# Releases\n\n## 0.1.10\n\nLater version\n\n## 0.1.1\n\nPrivate tabs\n\n## 0.1.0\n\nOlder version\n",
    );
    const out = artifacts(root, "0.1.1");
    expect(
      JSON.parse(readFileSync(join(out, "latest.json"), "utf8")).notes,
    ).toBe("Private tabs");
    const notes = readFileSync(join(out, "release-notes.md"), "utf8");
    expect(notes).toContain("Private tabs");
    expect(notes).toContain("docs/install.md");
    expect(notes).not.toContain("| bash");
    expect(notes).not.toContain("Older version");
  });

  it("points both Mac architectures at the signed universal package", () => {
    const root = fixture();
    const out = artifacts(root, "0.1.1");
    const manifest = JSON.parse(readFileSync(join(out, "latest.json"), "utf8"));
    expect(manifest.version).toBe("0.1.1");
    expect(manifest.platforms["darwin-aarch64"]).toEqual(
      manifest.platforms["darwin-x86_64"],
    );
    expect(manifest.platforms["darwin-aarch64"].signature).toBe(
      readFileSync(join(out, "SonicDB.app.tar.gz.sig"), "utf8"),
    );
    expect(manifest.platforms["darwin-aarch64"].url).toBe(
      "https://github.com/mkakim95/sonicdb-releases/releases/download/v0.1.1/SonicDB.app.tar.gz",
    );
    expect(() => validateArtifacts(root, "0.1.1", "another-commit")).toThrow(
      /commit/,
    );
  });

  it("refuses a package signed by a different updater key", () => {
    const root = fixture();
    artifacts(root, "0.1.1");
    const other = fixture();
    const config = JSON.parse(
      readFileSync(join(other, "src-tauri/tauri.conf.json"), "utf8"),
    );
    writeFileSync(
      join(root, "src-tauri/tauri.conf.json"),
      JSON.stringify(config),
    );
    expect(() => prepareArtifacts(root, "0.1.1", "source-sha")).toThrow(
      /signature|key/i,
    );
  });

  it("refuses tampered signed content and trusted comments before publishing", () => {
    const root = fixture();
    const out = artifacts(root, "0.1.1");
    const signed = readFileSync(join(out, "SonicDB.app.tar.gz.sig"), "utf8");
    const altered = Buffer.from(signed, "base64")
      .toString("utf8")
      .replace("timestamp:12345", "timestamp:12346");
    writeFileSync(
      join(out, "SonicDB.app.tar.gz.sig"),
      Buffer.from(altered).toString("base64"),
    );
    expect(() => prepareArtifacts(root, "0.1.1", "source-sha")).toThrow(
      /signature/i,
    );
    writeFileSync(join(out, "SonicDB.app.tar.gz.sig"), signed);
    writeFileSync(join(out, "SonicDB.app.tar.gz"), "tampered");
    expect(() => prepareArtifacts(root, "0.1.1", "source-sha")).toThrow(
      /signature/i,
    );
  });
});
