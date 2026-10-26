import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assetNames,
  releaseRepository,
  validateArtifacts,
} from "./release-artifacts.ts";

export type ReleaseRunner = (
  file: string,
  args: string[],
  inherit?: boolean,
) => string;
type Mode = "release" | "resume" | "publish";
const versionFiles = [
  "package.json",
  "package-lock.json",
  "src-tauri/tauri.conf.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
];
const readJson = (root: string, path: string) =>
  JSON.parse(readFileSync(join(root, path), "utf8"));

export function nextVersion(version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw new Error("Releases need a stable major.minor.patch version.");
  const parts = version.split(".").map(Number);
  parts[2]++;
  return parts.join(".");
}

function currentVersion(root: string) {
  const version: string = readJson(root, "package.json").version;
  nextVersion(version);
  const lock = readJson(root, "package-lock.json");
  const cargo = readFileSync(join(root, "src-tauri/Cargo.toml"), "utf8").match(
    /\[package\][\s\S]*?\nversion = "([^"]+)"/,
  );
  const cargoLock = readFileSync(
    join(root, "src-tauri/Cargo.lock"),
    "utf8",
  ).match(/\[\[package\]\]\nname = "sonicdb"\nversion = "([^"]+)"/);
  if (
    [
      lock.version,
      lock.packages[""].version,
      readJson(root, "src-tauri/tauri.conf.json").version,
      cargo?.[1],
      cargoLock?.[1],
    ].some((item) => item !== version)
  )
    throw new Error(
      "The npm, Tauri and Cargo versions must match before a release.",
    );
  return version;
}

export function writeVersions(root: string, version: string) {
  const before = currentVersion(root);
  for (const path of versionFiles) {
    const fullPath = join(root, path);
    if (path.endsWith(".json")) {
      const value = readJson(root, path);
      value.version = version;
      if (path === "package-lock.json") value.packages[""].version = version;
      writeFileSync(fullPath, JSON.stringify(value, null, 2) + "\n");
    } else {
      const source = readFileSync(fullPath, "utf8");
      const pattern = path.endsWith(".lock")
        ? /(\[\[package\]\]\nname = "sonicdb"\nversion = ")[^"]+("[\s\S]*)/
        : /(\[package\][\s\S]*?\nversion = ")[^"]+("[\s\S]*)/;
      if (!source.includes(`version = "${before}"`) || !pattern.test(source))
        throw new Error(`Cannot update version in ${path}.`);
      writeFileSync(fullPath, source.replace(pattern, `$1${version}$2`));
    }
  }
}

export function runRelease(options: {
  root: string;
  run: ReleaseRunner;
  platform: string;
  env: Record<string, string | undefined>;
  mode: Mode;
}) {
  const { root, run, mode, env } = options;
  if (options.platform !== "darwin")
    throw new Error("Build and publish macOS releases from a Mac.");
  if (run("git", ["status", "--porcelain"]).trim())
    throw new Error(
      "Commit or stash your changes before releasing. Only the version bump is committed automatically.",
    );
  if (run("git", ["branch", "--show-current"]).trim() !== "main")
    throw new Error("Run the release from main.");
  const remote = run("git", ["remote", "get-url", "origin"]).trim();
  if (
    !/^(?:https:\/\/github\.com\/|git@github\.com:)mkakim95\/sonicdb(?:\.git)?$/.test(
      remote,
    )
  )
    throw new Error("origin must point to mkakim95/sonicdb.");
  run("gh", ["auth", "status"]);
  for (const repo of ["mkakim95/sonicdb", releaseRepository]) {
    if (
      run("gh", [
        "api",
        `repos/${repo}`,
        "--jq",
        ".permissions.push",
      ]).trim() !== "true"
    )
      throw new Error(
        `GitHub write access is required for ${repo}. Run gh auth login.`,
      );
  }
  run("git", ["fetch", "origin", "main"], true);
  run("git", ["merge-base", "--is-ancestor", "origin/main", "HEAD"]);
  const current = currentVersion(root);
  const version = mode === "release" ? nextVersion(current) : current;
  const releases: { tagName: string; isDraft: boolean }[] = JSON.parse(
    run("gh", [
      "release",
      "list",
      "--repo",
      releaseRepository,
      "--limit",
      "100",
      "--json",
      "tagName,isDraft",
    ]),
  );
  const existing = releases.find(
    (release) => release.tagName === `v${version}`,
  );
  if (existing && (!existing.isDraft || mode === "release"))
    throw new Error(
      `Release v${version} already exists. Use a new version, or --resume/--publish for an unfinished draft.`,
    );
  // A draft cannot be made latest if a newer stable version was published elsewhere.
  const parts = version.split(".").map(Number);
  if (
    releases.some((release) => {
      if (release.isDraft || !/^v\d+\.\d+\.\d+$/.test(release.tagName))
        return false;
      const other = release.tagName.slice(1).split(".").map(Number);
      for (let i = 0; i < 3; i++) {
        if (other[i] !== parts[i]) return other[i] > parts[i];
      }
      return false;
    })
  )
    throw new Error(
      "A newer version is already published. Update this checkout before releasing.",
    );

  if (mode !== "publish") {
    if (
      !env.TAURI_SIGNING_PRIVATE_KEY &&
      !existsSync(join(root, ".release-keys/updater.key"))
    )
      throw new Error(
        "Missing updater signing key. Restore .release-keys/updater.key from your backup or set TAURI_SIGNING_PRIVATE_KEY.",
      );
    const targets = run("rustup", ["target", "list", "--installed"]);
    for (const target of ["aarch64-apple-darwin", "x86_64-apple-darwin"])
      if (!targets.split(/\s+/).includes(target))
        throw new Error(`Run rustup target add ${target} first.`);
    if (mode === "release") writeVersions(root, version);
    run("npm", ["run", "check:all"], true);
    if (mode === "release") {
      run("git", ["add", "--", ...versionFiles]);
      run("git", ["commit", "-m", `Release SonicDB ${version}`], true);
    }
    run("bash", ["scripts/release-macos.sh"], true);
  }
  const commit = run("git", ["rev-parse", "HEAD"]).trim();
  const out = validateArtifacts(root, version, commit);
  // Prevent edits made during a long build from silently entering a release.
  if (run("git", ["status", "--porcelain"]).trim())
    throw new Error(
      "The working tree changed during the release. Commit the intended source and rebuild.",
    );
  run("git", ["push", "origin", "HEAD:refs/heads/main"], true);
  const tag = `v${version}`;
  if (existing?.isDraft) {
    run(
      "gh",
      [
        "release",
        "upload",
        tag,
        "--repo",
        releaseRepository,
        "--clobber",
        ...assetNames.map((name) => join(out, name)),
      ],
      true,
    );
    run(
      "gh",
      [
        "release",
        "edit",
        tag,
        "--repo",
        releaseRepository,
        "--notes-file",
        join(out, "release-notes.md"),
      ],
      true,
    );
  } else {
    run(
      "gh",
      [
        "release",
        "create",
        tag,
        "--repo",
        releaseRepository,
        "--target",
        "main",
        "--draft",
        "--title",
        `SonicDB ${version}`,
        "--notes-file",
        join(out, "release-notes.md"),
        ...assetNames.map((name) => join(out, name)),
      ],
      true,
    );
  }
  run(
    "gh",
    [
      "release",
      "edit",
      tag,
      "--repo",
      releaseRepository,
      "--draft=false",
      "--latest",
    ],
    true,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const args = process.argv.slice(2);
  if (
    args.length > 1 ||
    (args.length && !["--resume", "--publish", "--help"].includes(args[0]))
  ) {
    console.error("Usage: npm run release [-- --resume|--publish]");
    process.exit(2);
  }
  if (args[0] === "--help") {
    console.log(
      "npm run release: bump patch, check, commit version, build on this Mac, push main, publish.\n--resume: check and rebuild the current committed version, then push and publish.\n--publish: push and publish already built artifacts from the current commit.",
    );
  } else {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const run: ReleaseRunner = (file, commandArgs, inherit = false) => {
      const result = spawnSync(file, commandArgs, {
        cwd: root,
        encoding: "utf8",
        stdio: inherit ? "inherit" : "pipe",
      });
      if (result.error || result.status !== 0) {
        const detail =
          result.error?.message ||
          result.stderr?.trim() ||
          `exit ${result.status}`;
        throw new Error(`${file} ${commandArgs.join(" ")} failed: ${detail}`);
      }
      return result.stdout?.trim() ?? "";
    };
    try {
      runRelease({
        root,
        run,
        platform: process.platform,
        env: process.env,
        mode:
          args[0] === "--resume"
            ? "resume"
            : args[0] === "--publish"
              ? "publish"
              : "release",
      });
    } catch (error) {
      console.error(
        `Release stopped: ${error instanceof Error ? error.message : error}\nIf the version was already bumped, fix the failure and commit it, then use npm run release -- --resume. If the build finished, use npm run release -- --publish.`,
      );
      process.exitCode = 1;
    }
  }
}
