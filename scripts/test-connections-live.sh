#!/usr/bin/env bash
# Disposable local services only. No existing databases or credentials are read.
set -euo pipefail
cd "$(dirname "$0")/.."
task_dir=$(mktemp -d "${TMPDIR:-/tmp}/nimbledb-connections.XXXXXX")
pg_id=""
ch_id=""
cleanup() {
  if [ -n "$pg_id" ]; then docker rm -f "$pg_id" >/dev/null 2>&1 || true; fi
  if [ -n "$ch_id" ]; then docker rm -f "$ch_id" >/dev/null 2>&1 || true; fi
  rm -rf "$task_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker info >/dev/null
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$task_dir/server.key" -out "$task_dir/server.crt" \
  -days 1 -subj '/CN=localhost' \
  -addext 'subjectAltName=DNS:localhost' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'extendedKeyUsage=serverAuth' 2>"$task_dir/openssl.log"
chmod 600 "$task_dir/server.key"

pg_id=$(docker run -d --rm --label nimbledb.test=connections \
  -p 127.0.0.1::5432 -e POSTGRES_USER=nimbledb \
  -e POSTGRES_PASSWORD=nimbledb-test-only -e POSTGRES_DB=nimbledb postgres:16-alpine)
ch_id=$(docker run -d --rm --label nimbledb.test=connections \
  -p 127.0.0.1::8123 -e CLICKHOUSE_USER=nimbledb \
  -e CLICKHOUSE_PASSWORD=nimbledb-test-only --memory=2g --cpus=2 \
  clickhouse/clickhouse-server:26.3-alpine)

ready=false
for ((attempt=0; attempt<60; attempt++)); do
  if docker exec "$pg_id" pg_isready -U nimbledb >/dev/null 2>&1 \
    && docker exec "$ch_id" clickhouse-client --user nimbledb \
      --password nimbledb-test-only --query 'SELECT 1' >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  echo "Temporary PostgreSQL/ClickHouse did not become ready within 60 seconds." >&2
  exit 1
fi

docker cp "$task_dir/server.crt" "$pg_id:/tmp/server.crt"
docker cp "$task_dir/server.key" "$pg_id:/tmp/server.key"
docker exec "$pg_id" chown postgres:postgres /tmp/server.key /tmp/server.crt
for sql in \
  "ALTER SYSTEM SET ssl_cert_file = '/tmp/server.crt'" \
  "ALTER SYSTEM SET ssl_key_file = '/tmp/server.key'" \
  "ALTER SYSTEM SET ssl = 'on'" \
  'SELECT pg_reload_conf()'; do
  docker exec "$pg_id" psql -U nimbledb -d nimbledb -c "$sql" >/dev/null
done

export NIMBLEDB_TEST_PG_PORT
export NIMBLEDB_TEST_CH_PORT
export NIMBLEDB_TEST_CA="$task_dir/server.crt"
export NIMBLEDB_TEST_TLS_KEY="$task_dir/server.key"
NIMBLEDB_TEST_PG_PORT=$(docker port "$pg_id" 5432/tcp | sed 's/.*://')
NIMBLEDB_TEST_CH_PORT=$(docker port "$ch_id" 8123/tcp | sed 's/.*://')

# macOS Keychain check creates/reads/deletes one random NimbleDB entry.
cargo test --manifest-path src-tauri/Cargo.toml --locked live_ -- --ignored --test-threads=1
