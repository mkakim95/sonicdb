# Run your first query

[Install SonicDB](install.md) and have a PostgreSQL test database ready. You need a login that can connect. The example reads no tables and changes no data.

1. Click **Add connection** and choose PostgreSQL. Give the profile a name such as **Local demo**. Enter the host, port (usually 5432), username, database and password if required. Or choose **Import from URL** for a PostgreSQL URI. JDBC URLs are unsupported.
2. Leave **Use SSL** enabled to verify the server certificate and hostname. Supply the trusted CA if required. Only for a deliberately unencrypted local test server on loopback, open **TLS / SSL** and clear **Use SSL**. Never downgrade a remote connection to work around a certificate error.
3. Select **Read-only connection** for an extra safeguard. Use a database role with limited permissions. Click **Test connection**. This runs a separate probe. Click **Save connection** to store the profile. Saved passwords go to macOS Keychain.
4. The first tab still says **No connection**. Click **Select connection** in its toolbar, choose **Local demo** and verify the database. Saving a profile does not run editor SQL.
5. Paste the query below. Press **⌘Enter** or click **Run**.

```sql
SELECT 1 AS id, 'Ada' AS name
UNION ALL SELECT 2, 'Lin'
ORDER BY id;
```

| id | name |
| --- | --- |
| 1 | Ada |
| 2 | Lin |

Ordinary tabs can restore SQL drafts and record query history. For sensitive SQL, choose **New private SQL tab** before typing and select the connection in that tab. Private tabs skip draft recovery and history. Explicit saves, clipboard copies and server logs are separate.

## Other connections

- ClickHouse uses HTTP(S). Use port 8443 for the usual HTTPS endpoint. Native TCP port 9000 will not work. For a local HTTP-only fixture the usual port is 8123.
- See [AWS and Redshift](user-guide.md#aws-databases), [SSH](user-guide.md#ssh-tunnel) or [connection settings](user-guide.md#connections).
- Use **⌘K** for commands or **⌘O** to find a table. Learn about [results](user-guide.md#results) and [export](user-guide.md#export).
