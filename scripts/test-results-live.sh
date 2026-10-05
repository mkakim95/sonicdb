#!/usr/bin/env bash
# Isolated generated fixtures only. Writes reports, never reads saved connections.
set -euo pipefail
cd "$(dirname "$0")/.."
export SONICDB_ACCEPTANCE_OUTPUT="${SONICDB_ACCEPTANCE_OUTPUT:-$PWD/artifacts/results-live}"
mkdir -p "$SONICDB_ACCEPTANCE_OUTPUT"
# Do not let a failed rerun leave a prior passing engine report.
rm -f "$SONICDB_ACCEPTANCE_OUTPUT/postgres.json" "$SONICDB_ACCEPTANCE_OUTPUT/clickhouse.json"
pg_id=""
ch_id=""
cleanup() {
  if [ -n "$pg_id" ]; then docker rm -fv "$pg_id" >/dev/null 2>&1 || true; fi
  if [ -n "$ch_id" ]; then docker rm -fv "$ch_id" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
docker info >/dev/null
pg_id=$(docker run -d --rm --label sonicdb.test=results-acceptance \
  -p 127.0.0.1::5432 -e POSTGRES_USER=sonicdb \
  -e POSTGRES_PASSWORD=sonicdb-test-only -e POSTGRES_DB=sonicdb postgres:16-alpine)
ch_id=$(docker run -d --rm --label sonicdb.test=results-acceptance \
  -p 127.0.0.1::8123 -e CLICKHOUSE_USER=sonicdb \
  -e CLICKHOUSE_PASSWORD=sonicdb-test-only --memory=2g --cpus=2 \
  clickhouse/clickhouse-server:26.3-alpine)
ready=false
for ((attempt=0; attempt<60; attempt++)); do
  if docker exec "$pg_id" pg_isready -U sonicdb >/dev/null 2>&1 \
    && docker exec "$ch_id" clickhouse-client --user sonicdb \
      --password sonicdb-test-only --query 'SELECT 1' >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  echo "Disposable PostgreSQL/ClickHouse did not become ready in 60 seconds." >&2
  exit 1
fi
export SONICDB_TEST_PG_PORT
export SONICDB_TEST_CH_PORT
SONICDB_TEST_PG_PORT=$(docker port "$pg_id" 5432/tcp | sed 's/.*://')
SONICDB_TEST_CH_PORT=$(docker port "$ch_id" 8123/tcp | sed 's/.*://')
cargo test --manifest-path src-tauri/Cargo.toml --locked "${SONICDB_ACCEPTANCE_FILTER:-acceptance_}" -- --ignored --test-threads=1 --nocapture
printf 'Backend acceptance reports: %s\n' "$SONICDB_ACCEPTANCE_OUTPUT"
