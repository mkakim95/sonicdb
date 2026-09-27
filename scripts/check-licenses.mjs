import { readFileSync } from "node:fs";

// SonicDB is offered under AGPL-3.0-only and under a separate commercial
// license (see LICENSING.md). A runtime dependency therefore has to allow both,
// so only permissive licenses are accepted. The Rust side applies the same
// policy through src-tauri/deny.toml.
const allowed = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC0-1.0",
  "ISC",
  "MIT",
  "Python-2.0",
]);

// Enough of SPDX for what package-lock.json records: `A OR B`, `A AND B` and
// one level of parentheses around either.
function permits(expression) {
  const bare = expression.trim().replace(/^\((.*)\)$/, "$1");
  return bare.split(/\s+OR\s+/).some((choice) =>
    choice
      .replace(/[()]/g, "")
      .split(/\s+AND\s+/)
      .every((license) => allowed.has(license.trim())),
  );
}

const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const refused = [];
let checked = 0;
for (const [path, entry] of Object.entries(lock.packages)) {
  // The root entry is SonicDB itself; dev-only packages never ship.
  if (!path || entry.dev || entry.devOptional) continue;
  checked += 1;
  const license = entry.license ?? "UNKNOWN";
  if (!permits(license)) {
    const name = path.replace(/^.*node_modules\//, "");
    refused.push(`${name}@${entry.version}: ${license}`);
  }
}

if (refused.length > 0) {
  console.error(
    "These runtime npm dependencies have licenses outside the allowed list:",
  );
  for (const line of refused) console.error(`  ${line}`);
  console.error("See scripts/check-licenses.mjs and LICENSING.md.");
  process.exit(1);
}
console.log(`npm licenses ok (${checked} runtime packages)`);
