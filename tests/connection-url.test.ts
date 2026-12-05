import { describe, expect, it } from "vitest";
import { parseConnectionUrl } from "../src/connections/connectionUrl";

const defaultTls =
  "TLS verification is enabled by default for imported PostgreSQL URLs.";
const stricterTls =
  "SonicDB will also verify the server certificate and hostname.";

describe("connection URL parser", () => {
  it.each([
    [
      "postgresql://db_user:example@example.abcdefgh1234.eu-central-1.rds.amazonaws.com:5432/app?sslmode=verify-full",
      {
        engine: "postgresql",
        host: "example.abcdefgh1234.eu-central-1.rds.amazonaws.com",
        port: 5432,
        database: "app",
        username: "db_user",
        password: "example",
        tlsMode: "verify-full",
        connectTimeoutSeconds: 10,
        notices: [],
      },
    ],
    [
      "postgres://alice:p%40ss%3Aword@db.example.test:5433/app?sslmode=verify-full",
      {
        engine: "postgresql",
        host: "db.example.test",
        port: 5433,
        database: "app",
        username: "alice",
        password: "p@ss:word",
        tlsMode: "verify-full",
        connectTimeoutSeconds: 10,
        notices: [],
      },
    ],
    [
      "postgresql://alice:p%252F@db.example.test/app",
      {
        engine: "postgresql",
        host: "db.example.test",
        port: 5432,
        database: "app",
        username: "alice",
        password: "p%2F",
        tlsMode: "verify-full",
        connectTimeoutSeconds: 10,
        notices: [defaultTls],
      },
    ],
    [
      "postgresql://alice:p+q@[::1]:5432/app?sslmode=disable",
      {
        engine: "postgresql",
        host: "::1",
        port: 5432,
        database: "app",
        username: "alice",
        password: "p+q",
        tlsMode: "disable",
        connectTimeoutSeconds: 10,
        notices: [],
      },
    ],
    [
      "postgresql:///app?host=db.example.test&user=alice&connect_timeout=15",
      {
        engine: "postgresql",
        host: "db.example.test",
        port: 5432,
        database: "app",
        username: "alice",
        password: null,
        tlsMode: "verify-full",
        connectTimeoutSeconds: 15,
        notices: [defaultTls],
      },
    ],
    [
      "postgresql://alice@db.example.test/app?sslmode=require",
      {
        engine: "postgresql",
        host: "db.example.test",
        port: 5432,
        database: "app",
        username: "alice",
        password: null,
        tlsMode: "verify-full",
        connectTimeoutSeconds: 10,
        notices: [stricterTls],
      },
    ],
    [
      "postgresql://db.example.test/?user=a+b&password=p+q&dbname=app%23one&ssl=true",
      {
        engine: "postgresql",
        host: "db.example.test",
        port: 5432,
        database: "app#one",
        username: "a+b",
        password: "p+q",
        tlsMode: "verify-full",
        connectTimeoutSeconds: 10,
        notices: [stricterTls],
      },
    ],
    [
      "https://default:p%2Bass@ch.example.test:8443/?database=analytics",
      {
        engine: "clickhouse",
        host: "ch.example.test",
        port: 8443,
        database: "analytics",
        username: "default",
        password: "p+ass",
        tlsMode: "verify-full",
        connectTimeoutSeconds: 10,
        notices: [],
      },
    ],
    [
      "https://ch.example.test/?user=default&password=p%2Bass&database=analytics",
      {
        engine: "clickhouse",
        host: "ch.example.test",
        port: 443,
        database: "analytics",
        username: "default",
        password: "p+ass",
        tlsMode: "verify-full",
        connectTimeoutSeconds: 10,
        notices: [],
      },
    ],
    [
      "http://localhost:8123/",
      {
        engine: "clickhouse",
        host: "localhost",
        port: 8123,
        database: "default",
        username: "default",
        password: null,
        tlsMode: "disable",
        connectTimeoutSeconds: 10,
        notices: [],
      },
    ],
    [
      "http://u:p+q@localhost/?database=a+b",
      {
        engine: "clickhouse",
        host: "localhost",
        port: 80,
        database: "a b",
        username: "u",
        password: "p+q",
        tlsMode: "disable",
        connectTimeoutSeconds: 10,
        notices: [],
      },
    ],
    [
      "https://localhost/?user=a+b&password=p+q&database=na%C3%AFve",
      {
        engine: "clickhouse",
        host: "localhost",
        port: 443,
        database: "naïve",
        username: "a b",
        password: "p q",
        tlsMode: "verify-full",
        connectTimeoutSeconds: 10,
        notices: [],
      },
    ],
  ] as const)("parses %s exactly", (url, value) => {
    expect(parseConnectionUrl(url)).toEqual({ ok: true, value });
  });

  it.each([
    "postgresql://u@localhost:0/db",
    "postgresql://u@localhost:65536/db",
    "postgresql://u@localhost:12.3/db",
    "postgresql:///db",
    "postgresql://u@localhost/db?host=another",
    "postgresql://u:p@localhost/db?password=x",
    "postgresql://u@localhost/db?ssl=true&sslmode=require",
    "postgresql://u@localhost/db?password=a&password=b",
    "postgresql://u@localhost/db?connect_timeout=0",
    "postgresql://u@localhost/db?connect_timeout=121",
    "postgresql://u@localhost/db?connect_timeout=1.5",
    "postgresql://u@localhost/db?sslmode=prefer",
    "postgresql://u@localhost/db?ssl=false",
    "postgresql://u@localhost/db?options=-c",
    "postgresql://u@localhost/db?sslkey=secret",
    "postgresql://u@localhost/db?%73slkey=secret",
    "https://localhost/proxy/path?database=app",
    "https://localhost/dbname",
    "https://localhost/?query=DROP%20TABLE%20secret",
    "https://localhost/?session_id=secret",
    "clickhouse://localhost:9000/default",
    "clickhouses://localhost:9440/default",
    "jdbc:postgresql://localhost/db",
    "mysql://localhost/db",
    "psql 'postgresql://u:p@localhost/db'",
    "postgresql://u@host1,host2/db",
    "postgresql://u@/db?host=/tmp",
    "postgresql://u@::1/db",
    "postgresql://u@db%252Eexample.test/db",
    "postgresql:///db?host=db%252Eexample.test&user=u",
    "postgresql://u@localhost/db?user=%00",
    "postgresql://u:p%ZZ@localhost/db",
    "postgresql://u@localhost/db#fragment",
    "postgresql://u@localhost/db\n?user=a",
    "postgresql://u@localhost/db?VeryLongUnsafeKey%3DSecret=x",
  ])("rejects %s without exposing input or a partial draft", (url) => {
    const result = parseConnectionUrl(url);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result).toHaveProperty("code");
      expect(result).not.toHaveProperty("value");
      expect(result.message).not.toContain("secret");
      expect(result.message).not.toContain("DROP");
      expect(result.message).not.toContain("p%ZZ");
      expect(result.message).not.toContain(url);
    }
  });

  it("rejects more than 16 KiB of UTF-8 input", () => {
    expect(
      parseConnectionUrl("postgresql://u@localhost/db?" + "a".repeat(16 * 1024))
        .ok,
    ).toBe(false);
  });
  it("does not throw for non-string runtime input", () => {
    expect(parseConnectionUrl(null as unknown as string).ok).toBe(false);
  });
});

it("imports a Redshift URL with Redshift connection defaults", () => {
  expect(
    parseConnectionUrl("redshift://analyst@warehouse.example.test/dev"),
  ).toMatchObject({
    ok: true,
    value: {
      engine: "redshift",
      port: 5439,
      database: "dev",
      tlsMode: "verify-full",
      connectTimeoutSeconds: 60,
    },
  });
});

it("keeps the explicit connect timeout from a Redshift URL", () => {
  expect(
    parseConnectionUrl(
      "redshift://analyst@warehouse.example.test/dev?connect_timeout=18",
    ),
  ).toMatchObject({ ok: true, value: { connectTimeoutSeconds: 18 } });
});

it("warns about optional PostgreSQL client parameters without echoing their values", () => {
  const result = parseConnectionUrl(
    "postgres://user@host/db?application_name=private&pgbouncer=true&channel_binding=prefer",
  );
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.notices.join(" ")).toMatch(/application_name/);
  expect(result.value.notices.join(" ")).toMatch(/pgbouncer/);
  expect(result.value.notices.join(" ")).toMatch(/channel_binding/);
  expect(result.value.notices.join(" ")).not.toContain("private");
});

it.each(["require", "unknown"])(
  "refuses an unsupported channel binding requirement (%s)",
  (value) => {
    expect(
      parseConnectionUrl("postgres://user@host/db?channel_binding=" + value),
    ).toMatchObject({ ok: false });
  },
);
