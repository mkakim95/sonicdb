import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This deliberately supports the signatures used by SonicDB, rather than
// guessing at arbitrary Rust syntax. New shapes must get an explicit mapping.
const root =
  process.argv.length === 2
    ? resolve(dirname(fileURLToPath(import.meta.url)), "..")
    : process.argv.length === 4 && process.argv[2] === "--root"
      ? resolve(process.argv[3])
      : (() => {
          throw new Error("Usage: node scripts/generate-ipc.mjs [--root path]");
        })();
const sourceRoot = join(root, "src-tauri/src");
const outputRoot = join(root, "src/ipc/generated");

function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(directory, entry.name))
      : entry.name.endsWith(".rs")
        ? [join(directory, entry.name)]
        : [],
  );
}

// Hide comments and string bodies before looking for attributes/signatures.
// Keep positions and newlines so a body string cannot invent a command.
function codeOnly(source) {
  let output = "";
  for (let i = 0; i < source.length;) {
    const rest = source.slice(i);
    let end = i;
    if (rest.startsWith("//")) {
      end = source.indexOf("\n", i);
      if (end < 0) end = source.length;
    } else if (rest.startsWith("/*")) {
      let depth = 1;
      end = i + 2;
      while (depth && end < source.length) {
        if (source.startsWith("/*", end)) {
          depth++;
          end += 2;
        } else if (source.startsWith("*/", end)) {
          depth--;
          end += 2;
        } else end++;
      }
      if (depth) throw new Error("Unclosed Rust comment");
    } else {
      const raw = /^r(#+)?"/.exec(rest);
      const character =
        /^'(?:\\(?:u\{[a-fA-F0-9_]+\}|x[a-fA-F0-9]{2}|.)|[^'\\])'/.exec(rest);
      if (raw) {
        const delimiter = `"${raw[1] ?? ""}`;
        const finish = source.indexOf(delimiter, i + raw[0].length);
        if (finish < 0) throw new Error("Unclosed Rust raw string");
        end = finish + delimiter.length;
      } else if (character) end = i + character[0].length;
      else if (source[i] === '"') {
        end = i + 1;
        while (end < source.length) {
          if (source[end] === "\\") end += 2;
          else if (source[end++] === '"') break;
        }
        if (source[end - 1] !== '"') throw new Error("Unclosed Rust string");
      }
    }
    if (end > i) {
      output += source.slice(i, end).replace(/[^\n]/g, " ");
      i = end;
    } else output += source[i++];
  }
  return output;
}

function closing(text, start, open, close) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth++;
    if (text[i] === close && --depth === 0) return i;
  }
  throw new Error(`Unclosed ${open} in command signature`);
}

function split(text) {
  const values = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if ("<([".includes(text[i])) depth++;
    if (">)]".includes(text[i])) depth--;
    if (depth < 0) throw new Error(`Unsupported type syntax: ${text}`);
    if (text[i] === "," && depth === 0) {
      values.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0) throw new Error(`Unsupported type syntax: ${text}`);
  const last = text.slice(start).trim();
  if (last) values.push(last);
  return values;
}

const sources = files(sourceRoot).map((path) => ({
  path,
  code: codeOnly(readFileSync(path, "utf8")),
}));
const entry = sources.find(({ path }) => path === join(sourceRoot, "lib.rs"));
const handler = /tauri::generate_handler!\s*\[/.exec(entry?.code ?? "");
if (!handler) throw new Error("Missing registered command handler in lib.rs");
const bracket = handler.index + handler[0].lastIndexOf("[");
const registered = split(
  entry.code.slice(bracket + 1, closing(entry.code, bracket, "[", "]")),
);
const commands = new Map();
const registeredPaths = new Map();
for (const path of registered) {
  if (!/^(?:[a-zA-Z_]\w*::)*[a-zA-Z_]\w*$/.test(path))
    throw new Error(`Unsupported registered command: ${path}`);
  const name = path.split("::").at(-1);
  if (commands.has(name)) throw new Error(`Command registered twice: ${name}`);
  commands.set(name, null);
  registeredPaths.set(name, path);
}

const imports = new Set();
const derivedTypes = new Set();
for (const { code } of sources) {
  for (const match of code.matchAll(
    /((?:#\[[^\n]*\]\s*)+)pub(?:\([^)]*\))?\s+(?:struct|enum)\s+(\w+)/g,
  )) {
    if (
      match[1].includes("derive(ts_rs::TS)") &&
      match[1].includes("ts(export")
    )
      derivedTypes.add(match[2]);
  }
}
const generatedTypes = new Set(
  readdirSync(outputRoot)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => name.slice(0, -3)),
);
function type(rust) {
  rust = rust.trim();
  if (rust === "()") return "void";
  if (rust === "String") return "string";
  if (rust === "bool") return "boolean";
  // Serde serializes these as JSON numbers. Exact counts/keys represented as
  // String stay strings; this does not coerce values at runtime.
  if (/^(?:u(?:8|16|32|64)|i(?:8|16|32|64)|usize|isize|f32|f64)$/.test(rust))
    return "number";
  if (rust === "serde_json::Value") return "unknown";
  const generic = /^(Option|Vec|Result)<([\s\S]*)>$/.exec(rust);
  if (generic) {
    const inner = split(generic[2]);
    if (generic[1] === "Result") {
      if (inner.length !== 2 || inner[1] !== "String")
        throw new Error(`Unsupported command result: ${rust}`);
      return type(inner[0]);
    }
    if (inner.length !== 1)
      throw new Error(`Unsupported command type: ${rust}`);
    return generic[1] === "Option"
      ? `${type(inner[0])} | null`
      : `Array<${type(inner[0])}>`;
  }
  if (!/^(?:[a-zA-Z_]\w*::)*[a-zA-Z_]\w*$/.test(rust))
    throw new Error(`Unsupported command type: ${rust}`);
  const name = rust.split("::").at(-1);
  if (!derivedTypes.has(name) || !generatedTypes.has(name))
    throw new Error(
      `Missing ts-rs export for ${rust}; derive TS and run export_bindings first`,
    );
  imports.add(name);
  return name;
}

for (const { path, code } of sources) {
  for (const match of code.matchAll(
    /#\[tauri::command([^\]]*)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/g,
  )) {
    const [, attributes, name] = match;
    if (!commands.has(name)) continue;
    if (attributes.trim())
      throw new Error(`Unsupported command attribute for ${name}`);
    if (commands.get(name))
      throw new Error(`Ambiguous registered command: ${name}`);
    const sourceModule = relative(sourceRoot, path)
      .replace(/\.rs$/, "")
      .split("/")
      .filter((part) => !["lib", "mod"].includes(part));
    const registeredModule = registeredPaths.get(name).split("::").slice(0, -1);
    if (sourceModule.join("::") !== registeredModule.join("::")) {
      const parent = sources.find(
        ({ path: candidate }) =>
          candidate === join(sourceRoot, ...registeredModule, "mod.rs"),
      );
      const child = sourceModule.at(-1);
      if (
        sourceModule.slice(0, -1).join("::") !== registeredModule.join("::") ||
        !parent?.code.includes(`pub use ${child}::*;`)
      ) {
        throw new Error(
          `Unsupported registered command path for ${name}: ${registeredPaths.get(name)}`,
        );
      }
    }
    let cursor = match.index + match[0].length;
    while (/\s/.test(code[cursor])) cursor++;
    if (code[cursor] === "<") cursor = closing(code, cursor, "<", ">") + 1;
    while (/\s/.test(code[cursor])) cursor++;
    if (code[cursor] !== "(")
      throw new Error(`Unsupported command signature: ${name}`);
    const end = closing(code, cursor, "(", ")");
    const args = split(code.slice(cursor + 1, end)).flatMap((argument) => {
      const parameter = /^(\w+)\s*:\s*([\s\S]+)$/.exec(argument);
      if (!parameter)
        throw new Error(`Unsupported argument in ${name}: ${argument}`);
      const [, identifier, rust] = parameter;
      if (/^tauri::(?:AppHandle(?:<[^>]+>)?|State<[^>]+>)$/.test(rust))
        return [];
      const optional = /^Option</.test(rust);
      const field = identifier.replace(/_([a-z])/g, (_, letter) =>
        letter.toUpperCase(),
      );
      return [`${field}${optional ? "?" : ""}: ${type(rust)}`];
    });
    const body = code.indexOf("{", end + 1);
    if (body < 0) throw new Error(`Missing command body: ${name}`);
    const result = code.slice(end + 1, body).trim();
    if (result && !result.startsWith("->"))
      throw new Error(`Unsupported command result signature: ${name}`);
    commands.set(name, {
      args: args.length ? `{ ${args.join("; ")} }` : "Record<string, never>",
      result: result ? type(result.slice(2)) : "void",
      path: path.slice(sourceRoot.length + 1),
    });
  }
}
for (const [name, signature] of commands)
  if (!signature)
    throw new Error(`Missing registered command signature: ${name}`);

const output = [
  "// Generated by scripts/generate-ipc.mjs from registered Rust command signatures.",
  "// Do not edit. Payload declarations are generated separately by ts-rs.",
  ...[...imports]
    .sort()
    .map((name) => `import type { ${name} } from \"./${name}\";`),
  "",
  "export interface CommandContract {",
  ...[...commands]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([name, signature]) =>
        `  \"${name}\": { args: ${signature.args}; result: ${signature.result} };`,
    ),
  "}",
  "",
].join("\n");
writeFileSync(join(outputRoot, "commands.ts"), output);
// ts-rs can leave trailing whitespace beside generated documentation comments.
// Normalize it in the generation pipeline so freshness and Git checks agree.
for (const name of readdirSync(outputRoot).filter((name) =>
  name.endsWith(".ts"),
)) {
  const path = join(outputRoot, name);
  const source = readFileSync(path, "utf8");
  const normalized = source.replace(/[ \t]+(?=\r?$)/gm, "");
  if (normalized !== source) writeFileSync(path, normalized);
}
console.log(`Generated ${commands.size} registered IPC command contracts.`);
