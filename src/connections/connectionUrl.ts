import { REDSHIFT_CONNECT_TIMEOUT_SECONDS } from "./aws";
import type { Engine, TlsMode } from "./types";

export interface ParsedConnectionUrl {
  engine: Engine;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string | null;
  tlsMode: TlsMode;
  connectTimeoutSeconds: number;
  notices: string[];
}

export type ConnectionUrlResult =
  | { ok: true; value: ParsedConnectionUrl }
  | { ok: false; code: string; message: string };

type ParsedAuthority = {
  host: string;
  port: number | null;
  username: string | null;
  password: string | null;
};

const PG_KEYS = new Set([
  "host",
  "port",
  "dbname",
  "user",
  "password",
  "sslmode",
  "connect_timeout",
  "application_name",
  "pgbouncer",
  "channel_binding",
  "ssl",
]);
const CH_KEYS = new Set(["database", "user", "password"]);
const DEFAULT_TLS_NOTICE =
  "TLS verification is enabled by default for imported PostgreSQL URLs.";
const STRICTER_TLS_NOTICE =
  "SonicDB will also verify the server certificate and hostname.";

class UrlImportError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
function fail(code: string, message: string): never {
  throw new UrlImportError(code, message);
}
function decode(raw: string, formStyle = false): string {
  let value: string;
  try {
    value = decodeURIComponent(formStyle ? raw.replace(/\+/g, " ") : raw);
  } catch {
    fail("encoding", "The URL has invalid percent encoding.");
  }
  if (/[\x00-\x1f\x7f]/.test(value))
    fail("control", "The URL contains unsupported control characters.");
  return value;
}
function port(raw: string): number {
  if (!/^[0-9]+$/.test(raw)) fail("port", "Port must be between 1 and 65535.");
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number < 1 || number > 65535)
    fail("port", "Port must be between 1 and 65535.");
  return number;
}
function hostname(raw: string, alreadyDecoded = false): string {
  if (!raw) fail("host", "A TCP host is required.");
  if (raw.startsWith("[")) {
    if (!/^\[[^\]]+\]$/.test(raw))
      fail("host", "IPv6 hosts must be enclosed in brackets.");
    const inner = raw.slice(1, -1);
    try {
      const value = new URL(`http://[${inner}]/`);
      if (!value.hostname) fail("host", "Invalid IPv6 host.");
    } catch {
      fail("host", "Invalid IPv6 host.");
    }
    return inner;
  }
  const value = alreadyDecoded ? raw : decode(raw);
  // Match the native connection model so an imported address cannot change
  // when it reaches Test/Save. In particular, a literal %2E left after one
  // decoding pass must not turn into a dot in a second pass.
  if (
    !value ||
    value.length > 253 ||
    !/^[A-Za-z0-9._-]+$/.test(value) ||
    !/[A-Za-z0-9]/.test(value)
  )
    fail("host", "Use one TCP host without a path or port.");
  return value;
}
function authority(raw: string): ParsedAuthority {
  let userinfo: string | null = null;
  let hostport = raw;
  const at = raw.lastIndexOf("@");
  if (at >= 0) {
    userinfo = raw.slice(0, at);
    hostport = raw.slice(at + 1);
    if (userinfo.includes("@"))
      fail("format", "Encode special characters in URL credentials.");
  }
  let username: string | null = null;
  let password: string | null = null;
  if (userinfo !== null) {
    const separator = userinfo.indexOf(":");
    username = decode(separator < 0 ? userinfo : userinfo.slice(0, separator));
    if (separator >= 0) password = decode(userinfo.slice(separator + 1));
  }
  let hostRaw = hostport;
  let portRaw: string | null = null;
  if (hostport.startsWith("[")) {
    const close = hostport.indexOf("]");
    if (close < 0) fail("host", "IPv6 hosts must be enclosed in brackets.");
    hostRaw = hostport.slice(0, close + 1);
    const after = hostport.slice(close + 1);
    if (after) {
      if (!after.startsWith(":")) fail("host", "Invalid host or port.");
      portRaw = after.slice(1);
    }
  } else {
    const colon = hostport.indexOf(":");
    if (colon >= 0) {
      hostRaw = hostport.slice(0, colon);
      portRaw = hostport.slice(colon + 1);
      if (portRaw.includes(":"))
        fail("host", "IPv6 hosts must be enclosed in brackets.");
    }
  }
  return {
    host: hostRaw ? hostname(hostRaw) : "",
    port: portRaw === null ? null : port(portRaw),
    username,
    password,
  };
}
function queryParameters(raw: string, engine: Engine): Map<string, string> {
  const params = new Map<string, string>();
  if (!raw) return params;
  for (const pair of raw.split("&")) {
    if (!pair) fail("query", "The URL has an empty query parameter.");
    const separator = pair.indexOf("=");
    const key = decode(
      separator < 0 ? pair : pair.slice(0, separator),
      engine === "clickhouse",
    );
    const value = decode(
      separator < 0 ? "" : pair.slice(separator + 1),
      engine === "clickhouse",
    );
    if (params.has(key))
      fail("ambiguous", "The URL repeats a query parameter.");
    const allowed = engine === "clickhouse" ? CH_KEYS : PG_KEYS;
    if (!allowed.has(key)) {
      const safe =
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && key.length <= 32
          ? ` '${key}'`
          : "";
      fail(
        "unsupported",
        `Unsupported parameter${safe}. Fill this setting manually.`,
      );
    }
    params.set(key, value);
  }
  return params;
}
function duplicate(defined: boolean, params: Map<string, string>, key: string) {
  if (defined && params.has(key))
    fail("ambiguous", "The URL defines a connection setting more than once.");
}
function parse(raw: string): ParsedConnectionUrl {
  if (typeof raw !== "string")
    fail("format", "Enter a PostgreSQL, Redshift, or HTTP(S) connection URL.");
  if (new TextEncoder().encode(raw).length > 16 * 1024)
    fail("length", "Connection URL must be below 16 KiB.");
  const input = raw.trim();
  if (/[\x00-\x1f\x7f]/.test(input))
    fail("control", "The URL contains unsupported control characters.");
  if (input.includes("#")) fail("fragment", "URL fragments are not supported.");
  if (/%(?![0-9A-Fa-f]{2})/.test(input))
    fail("encoding", "The URL has invalid percent encoding.");
  const shape =
    /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?]*)(\/[^?]*)?(?:\?(.*))?$/.exec(input);
  if (!shape)
    fail(
      "format",
      "Enter a PostgreSQL or Redshift URI, or a ClickHouse HTTP(S) endpoint URL.",
    );
  const scheme = shape[1].toLowerCase();
  const engine: Engine =
    scheme === "redshift"
      ? "redshift"
      : scheme === "postgresql" || scheme === "postgres"
        ? "postgresql"
        : scheme === "http" || scheme === "https"
          ? "clickhouse"
          : fail(
              "format",
              "Use a PostgreSQL or Redshift URI, or a ClickHouse HTTP(S) URL.",
            );
  const auth = authority(shape[2]);
  const path = shape[3] ?? "";
  const params = queryParameters(shape[4] ?? "", engine);
  duplicate(auth.username !== null, params, "user");
  duplicate(auth.password !== null, params, "password");
  if (engine !== "clickhouse") {
    if (path && !/^\/[^/]*$/.test(path))
      fail("path", "Connection URLs support one database path.");
    const pathDatabase = path.length > 1 ? decode(path.slice(1)) : null;
    duplicate(!!auth.host, params, "host");
    duplicate(auth.port !== null, params, "port");
    duplicate(pathDatabase !== null, params, "dbname");
    if (params.has("ssl") && params.has("sslmode"))
      fail("ambiguous", "The URL defines TLS mode more than once.");
    const host = auth.host || hostname(params.get("host") ?? "", true);
    const rawTls = params.get("sslmode");
    const ssl = params.get("ssl");
    let tlsMode: TlsMode = "verify-full";
    const notices: string[] = [];
    for (const key of ["application_name", "pgbouncer", "channel_binding"]) {
      if (!params.has(key)) continue;
      if (
        key === "channel_binding" &&
        !["disable", "prefer"].includes(params.get(key)!)
      )
        fail(
          "unsupported",
          "This channel_binding setting cannot be enforced by SonicDB.",
        );
      notices.push(`SonicDB does not apply the '${key}' URL parameter.`);
    }
    if (rawTls === "disable") tlsMode = "disable";
    else if (rawTls === "verify-full") {
      // Exact supported mode.
    } else if (
      rawTls === "require" ||
      rawTls === "verify-ca" ||
      ssl === "true"
    ) {
      notices.push(STRICTER_TLS_NOTICE);
    } else if (rawTls !== undefined || ssl !== undefined) {
      fail(
        "tls",
        "This TLS mode is not supported by URL import. Fill the form manually.",
      );
    } else
      notices.push(
        engine === "redshift"
          ? "TLS verification is enabled by default for imported Redshift URLs."
          : DEFAULT_TLS_NOTICE,
      );
    const timeout = params.get("connect_timeout");
    const defaultTimeout =
      engine === "redshift" ? REDSHIFT_CONNECT_TIMEOUT_SECONDS : 10;
    if (
      timeout !== undefined &&
      (!/^[0-9]+$/.test(timeout) ||
        Number(timeout) < 1 ||
        Number(timeout) > 120)
    )
      fail(
        "timeout",
        "Connect timeout must be an integer from 1 to 120 seconds.",
      );
    return {
      engine,
      host,
      port:
        auth.port ??
        (params.has("port")
          ? port(params.get("port")!)
          : engine === "redshift"
            ? 5439
            : 5432),
      database: pathDatabase ?? params.get("dbname") ?? "",
      username: auth.username ?? params.get("user") ?? "",
      password: auth.password ?? params.get("password") ?? null,
      tlsMode,
      connectTimeoutSeconds:
        timeout === undefined ? defaultTimeout : Number(timeout),
      notices,
    };
  }
  if (!auth.host) fail("host", "A TCP host is required.");
  if (path !== "" && path !== "/")
    fail("path", "ClickHouse HTTP URLs must use an empty path or '/'.");
  return {
    engine,
    host: auth.host,
    port: auth.port ?? (scheme === "https" ? 443 : 80),
    database: params.get("database") ?? "default",
    username: auth.username ?? params.get("user") ?? "default",
    password: auth.password ?? params.get("password") ?? null,
    tlsMode: scheme === "https" ? "verify-full" : "disable",
    connectTimeoutSeconds: 10,
    notices: [],
  };
}

export function parseConnectionUrl(raw: string): ConnectionUrlResult {
  try {
    return { ok: true, value: parse(raw) };
  } catch (error) {
    if (error instanceof UrlImportError)
      return { ok: false, code: error.code, message: error.message };
    return {
      ok: false,
      code: "format",
      message:
        "The connection URL could not be imported. Fill the form manually.",
    };
  }
}
