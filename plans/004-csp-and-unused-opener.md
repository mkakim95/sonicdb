# Plan 004: Set a Content Security Policy and remove the unused opener plugin

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat 898d48d..HEAD -- src-tauri/tauri.conf.json src-tauri/capabilities src-tauri/Cargo.toml src-tauri/src/lib.rs package.json .github/workflows/check.yml scripts/check.mjs`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED. A CSP that is too strict breaks the packaged app while every browser test still passes, so this plan adds a test that applies the real policy.
- **Depends on**: none (plans 001–003 are already on this branch)
- **Category**: security
- **Planned at**: commit `898d48d`, 2026-09-27

## Why this matters

The webview runs with no Content Security Policy (`"csp": null`). No HTML
sinks were found (`v-html`, `innerHTML` and `eval` are all absent), so there
is no known hole today. But the webview can call every Tauri command, which
means running SQL on saved production connections and writing files. Any
future injection bug would get all of that with no second barrier. A CSP that
allows only the app's own scripts is that barrier.

Separately, `tauri-plugin-opener` is compiled in and granted
`opener:default`, which lets page script open URLs and files with the system
handler. The frontend never uses it, so it is attack surface with no benefit.

## Current state

- `src-tauri/tauri.conf.json` (lines 22–26):
  ```json
      "security": {
        "csp": null
      }
  ```
- `src-tauri/capabilities/default.json`:
  ```json
    "permissions": [
      "core:default",
      "opener:default"
    ]
  ```
- `src-tauri/src/lib.rs:177`: `.plugin(tauri_plugin_opener::init());`, the
  last call in the builder chain before `;`.
- `src-tauri/Cargo.toml`: `tauri-plugin-opener = "2"` under `[dependencies]`.
- `package.json`: `"@tauri-apps/plugin-opener": "^2"` under `dependencies`.
  `grep -rn "plugin-opener" src` finds no match. The identifiers named
  `opener` in `src/components/*.vue` are local variables for the focused
  element, not this plugin.
- What the frontend loads (checked at planning time):
  - Scripts are same-origin bundles only. `dist/assets/*.js` contain no `eval(` or `new Function(`.
  - A module Web Worker at `src/editor/formatClient.ts:45`:
    `new Worker(new URL("./format.worker.ts", import.meta.url), { type: "module" })`.
    The build emits it as `dist/assets/format.worker-*.js` (same origin).
  - **CodeMirror injects `<style>` elements at runtime.** `style-mod` uses
    `document.createElement("style")` when the document has a `<head>`, so
    `style-src` must allow `'unsafe-inline'`. Style injection is far less
    dangerous than script injection, and this is the usual trade-off for
    CodeMirror.
  - There are no `url()`, `@font-face` or `data:` references in `src/styles`.
    Icons are inline SVG elements, not image files.
  - IPC: in Tauri 2 on macOS, `invoke` uses the `ipc:` custom protocol, with
    `http://ipc.localhost` as a fallback. `connect-src` must allow both.
- Tauri adds nonces or hashes for its own injected scripts to `script-src`
  automatically when a CSP is configured. The config does not need to list
  them.
- The existing browser tests (`playwright.config.ts`) run against the Vite dev
  server with **no** CSP, so they cannot catch a policy that is too strict.
  The Vite dev server also injects CSS as inline `<style>` tags. Production
  uses CSS files. The new test below therefore runs against `vite preview`
  (the built `dist/`), not the dev server.
- Pattern for a spec that needs no IPC mock: `tests/ui/format-worker.spec.ts`.
  It opens `/`, types into `getByRole("textbox", { name: "SQL editor" })` and
  formats with `${modifier}+Alt+l`, where
  `modifier = process.platform === "darwin" ? "Meta" : "Control"`. The app
  runs in browser preview mode without Tauri.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Frontend check | `npm run check` | exit 0 |
| New CSP test (after Step 2) | `npm run test:csp` | all pass |
| Existing UI tests | `npm run test:ui` | all pass (273 at planning time) |
| Rust build/test | `cargo test --manifest-path src-tauri/Cargo.toml --locked` | all pass (after the lockfile is updated in Step 4) |
| Clippy | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings` | exit 0 |
| Desktop build | `npm run build:desktop` | exit 0, writes `src-tauri/target/release/bundle/macos/SonicDB.app` |

## Scope

**In scope:**
- `src-tauri/tauri.conf.json`: the `security.csp` value only
- `src-tauri/capabilities/default.json`: remove `opener:default`
- `src-tauri/src/lib.rs`: remove the `.plugin(tauri_plugin_opener::init())` call
- `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`: remove `tauri-plugin-opener`
- `package.json`, `package-lock.json`: remove `@tauri-apps/plugin-opener`, add the `test:csp` script
- `playwright.csp.config.ts` (create), `tests/csp/csp.spec.ts` (create)
- `.github/workflows/check.yml`, `scripts/check.mjs`: add the CSP test
- `README.md`: one sentence in the "Check and build" section

**Out of scope:**
- Any Vue component or CSS change made to satisfy the CSP. If the policy
  blocks something the app needs, adjust the policy within the limits under
  STOP conditions, or stop.
- `vite.config.ts` and `playwright.config.ts`
- `devCsp` and any development-only policy

## Git workflow

- Branch: `advisor/004-csp-and-unused-opener`
- Conventional commits, for example `chore: drop the unused opener plugin`, then
  `feat: enforce a content security policy in the webview`.
- Do NOT push or open a PR unless instructed.

## Steps

### Step 1: Remove the opener plugin

1. In `src-tauri/src/lib.rs`, delete the line `.plugin(tauri_plugin_opener::init());`
   and move the terminating `;` to the previous builder call
   (`.manage(sql_files::SqlFileState::default());`).
2. In `src-tauri/capabilities/default.json`, delete `"opener:default"` and the
   trailing comma before it, so the array is `["core:default"]`.
3. In `src-tauri/Cargo.toml`, delete the `tauri-plugin-opener = "2"` line.
4. Run `npm uninstall @tauri-apps/plugin-opener`. This updates `package.json`
   and `package-lock.json`.
5. Run `cargo check --manifest-path src-tauri/Cargo.toml` (without `--locked`)
   so Cargo drops the crate from `Cargo.lock`.

**Verify**: `grep -rn "opener" src-tauri/src/lib.rs src-tauri/Cargo.toml src-tauri/capabilities package.json` → no output.
**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked` → all pass.
**Verify**: `npm run check` → exit 0.

### Step 2: Add a test that applies the CSP to the built frontend

Create `playwright.csp.config.ts` in the repo root:

```ts
import { defineConfig } from "@playwright/test";
// Serves the production build, not the dev server: Vite's dev server injects
// inline styles and scripts that the packaged app never loads.
export default defineConfig({
  testDir: "./tests/csp",
  fullyParallel: false,
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:4173",
    viewport: { width: 1200, height: 800 },
    trace: "retain-on-failure",
  },
  projects: [{ name: "webkit", use: { browserName: "webkit" } }],
  webServer: {
    command:
      "npm run build && npx vite preview --host 127.0.0.1 --port 4173 --strictPort",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env.CI,
  },
});
```

Create `tests/csp/csp.spec.ts`. It must:
1. Read the policy from `src-tauri/tauri.conf.json`
   (`JSON.parse(readFileSync(...)).app.security.csp`), so the test and the app
   share one source. If the value is not a non-empty string, fail with a clear
   message.
2. Before navigating, call `page.route("**/*", ...)`. The handler fetches the
   real response with `route.fetch()` and fulfils it with the same response
   plus the header `content-security-policy: <policy>`.
3. Record violations: collect `page.on("console")` messages containing
   `"Refused to"` or `"Content Security Policy"`. Also use
   `page.addInitScript` to register a `securitypolicyviolation` listener that
   pushes `` `${e.violatedDirective} ${e.blockedURI}` `` onto `window.__cspViolations`.
4. Exercise the app like `tests/ui/format-worker.spec.ts` does:
   - `page.goto("/")` and wait for the SQL editor textbox to be visible
     (CodeMirror has injected its styles by then);
   - fill `select a,b from t;`, press `${modifier}+Alt+l`, and expect the
     editor lines to become `["select", "  a,", "  b", "from", "  t;"]`. This
     starts the module worker;
   - `expect(page.workers()).toHaveLength(1)`.
5. Assert that `window.__cspViolations` is empty and that no violation console
   messages were collected.

Add to `package.json` scripts: `"test:csp": "playwright test -c playwright.csp.config.ts"`.

**Verify** (the policy is still `null`): `npm run test:csp` → fails at the
"policy is not a string" check. That shows the test reads the config.

### Step 3: Set the policy

In `src-tauri/tauri.conf.json`, replace `"csp": null` with this single string:

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; worker-src 'self'; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'self'; form-action 'none'
```

**Verify**: `npm run test:csp` → passes with zero violations.

If it fails with a violation, read the blocked directive and URI:
- `worker-src` for a `blob:` URI: add `blob:` to `worker-src` only.
- `img-src` for a `data:` URI: already allowed. For a different scheme, STOP.
- Anything touching `script-src`: STOP (see STOP conditions).

**Verify (negative)**: temporarily change `style-src 'self' 'unsafe-inline'`
to `style-src 'self'` and run `npm run test:csp`. It must fail because of
CodeMirror's injected styles. Revert the change. This proves the test sees
real violations.

### Step 4: Check the packaged app

Run `npm run build:desktop`. Then launch
`src-tauri/target/release/bundle/macos/SonicDB.app` and check that the window
shows the editor, that typing SQL and pressing ⌥⌘L formats it, and that
Settings opens.

If the environment cannot launch a GUI application, write in your report
that this step was not performed. Do not claim it passed.

**Verify**: `npm run build:desktop` → exit 0.

### Step 5: Wire the test into the gates

- `.github/workflows/check.yml`, job `deterministic`: add
  `- run: npm run test:csp` right after `- run: npm run test:ui`.
- `scripts/check.mjs`: add `[npm, ["run", "test:csp"]]` after the
  `[npm, ["run", "test:ui"]]` entry.
- `README.md`, section "Check and build": after the sentence listing what
  `check:all` runs, add: "`npm run test:csp` loads the production build under
  the Content Security Policy from `src-tauri/tauri.conf.json` and fails on
  any violation."

**Verify**: `node --check scripts/check.mjs` → exit 0.
**Verify**: `npm run format:check` → passes.
**Verify**: `ruby -ryaml -e 'YAML.load_file(".github/workflows/check.yml")'` → exit 0.

## Test plan

- New: `tests/csp/csp.spec.ts` (Step 2), checked in both directions (Step 3:
  it passes with the policy and fails when `'unsafe-inline'` is removed from
  `style-src`).
- Existing suites unchanged: `npm run test:ui`, `npm run check` and `cargo test` all pass.

## Done criteria

- [ ] `grep -n '"csp": null' src-tauri/tauri.conf.json` → no output
- [ ] `grep -rn "opener" src-tauri/src/lib.rs src-tauri/Cargo.toml src-tauri/capabilities package.json` → no output
- [ ] `npm run test:csp` passes; `npm run test:ui` passes; `npm run check` exits 0
- [ ] `cargo test … --locked` and `cargo clippy … -D warnings` exit 0
- [ ] `npm run build:desktop` exits 0; the result of the manual launch is stated in the report
- [ ] `plans/README.md` status row updated

## STOP conditions

- Making the app work requires `'unsafe-eval'`, or `'unsafe-inline'` in
  `script-src`. That would remove most of the protection. Report which
  resource needs it.
- The packaged app shows a blank window or a broken editor even though
  `npm run test:csp` passes. Tauri's runtime policy differs from the one the
  test applies. Report what you see and revert Step 3.
- `route.fulfill` in WebKit does not apply the injected header (the negative
  check in Step 3 does not fail). The test then proves nothing. Report it
  instead of shipping a test that cannot fail.
- `npm uninstall` or `cargo check` changes anything in the lockfiles besides
  removing the opener packages and their now-unused transitive dependencies.

## Maintenance notes

- Any new resource type needs a CSP entry, and `npm run test:csp` will fail
  until it has one. Examples are a web font, an image from the asset protocol
  (`asset: http://asset.localhost`), or an external link opened in the webview.
  That failure is intended.
- If a future feature needs to open URLs in the system browser, bring back
  `tauri-plugin-opener` with a scoped permission (`opener:allow-open-url` with
  an allowlist), not `opener:default`.
