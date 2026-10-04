import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
function generate(
  signature: string,
  registered = "read_value",
  staleExport?: string,
) {
  const root = mkdtempSync(join(tmpdir(), "sonicdb-ipc-"));
  roots.push(root);
  mkdirSync(join(root, "src-tauri/src"), { recursive: true });
  mkdirSync(join(root, "src/ipc/generated"), { recursive: true });
  if (staleExport)
    writeFileSync(
      join(root, `src/ipc/generated/${staleExport}.ts`),
      `export type ${staleExport} = {};`,
    );
  writeFileSync(
    join(root, "src-tauri/src/lib.rs"),
    `${signature}\nfn run() { tauri::generate_handler![${registered}] }`,
  );
  return () => {
    execFileSync(
      process.execPath,
      ["scripts/generate-ipc.mjs", "--root", root],
      { encoding: "utf8", stdio: "pipe" },
    );
    return readFileSync(join(root, "src/ipc/generated/commands.ts"), "utf8");
  };
}
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true })),
);

describe("IPC signature generator", () => {
  it("derives camelCase arguments and Option omission from registered signatures", () => {
    const output = generate(`#[tauri::command]
pub async fn read_value<R: tauri::Runtime>(app: tauri::AppHandle<R>, state: tauri::State<'_, Store>, profile_id: String, before: Option<i64>, rows: Vec<usize>) -> Result<Option<String>, String> { todo!() }
#[tauri::command]
fn unregistered(value: Unsupported) {}`)();
    expect(output).toContain(
      '"read_value": { args: { profileId: string; before?: number | null; rows: Array<number> }; result: string | null };',
    );
    expect(output).not.toContain("unregistered");
  });
  it("fails when a registered payload has no ts-rs export", () => {
    expect(
      generate("#[tauri::command]\nfn read_value(input: MissingPayload) {}"),
    ).toThrow(/MissingPayload/);
  });
  it("refuses stale payload files without a current Rust TS derive", () => {
    expect(
      generate(
        "pub struct OldPayload {}\n#[tauri::command]\nfn read_value(input: OldPayload) {}",
        "read_value",
        "OldPayload",
      ),
    ).toThrow(/ts-rs export/);
  });
  it("rejects a registered module path that does not expose the command", () => {
    expect(
      generate(
        "#[tauri::command]\nfn read_value() {}",
        "wrong_module::read_value",
      ),
    ).toThrow(/registered command path/);
  });
  it("fails closed on command rename attributes and unsupported argument syntax", () => {
    expect(
      generate(
        '#[tauri::command(rename_all = "snake_case")]\nfn read_value(profile_id: String) {}',
      ),
    ).toThrow(/command attribute/);
    expect(
      generate("#[tauri::command]\nfn read_value((a, b): (String, String)) {}"),
    ).toThrow(/argument/);
  });
  it("fails when a registered command is missing or registered twice", () => {
    expect(generate("fn read_value() {}")).toThrow(/registered command/);
    expect(
      generate(
        "#[tauri::command]\nfn read_value() {}",
        "read_value, read_value",
      ),
    ).toThrow(/registered twice/);
  });
  it("ignores nested comments and string contents without swallowing later commands", () => {
    const output =
      generate(`/* outer /* inner */ #[tauri::command] fn read_value(x: Bad) {} */
fn strings() { let quote = '\\"'; let literal = r#"#[tauri::command] fn read_value(x: Bad) {}"#; }
#[tauri::command]
fn read_value(profile_id: String) -> String { todo!() }`)();
    expect(output).toContain("profileId: string");
  });
});
