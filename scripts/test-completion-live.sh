#!/usr/bin/env bash
# Disposable local services only. No existing databases or credentials are read.
# Proves that SQL the completion code inserts runs on real servers: names with
# spaces, dots, quotes, capitals, reserved words and Cyrillic, completed and
# then executed by an independent client inside each container.
set -euo pipefail
cd "$(dirname "$0")/.."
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
pg_id=$(docker run -d --rm --label sonicdb.test=completion \
  -e POSTGRES_USER=sonicdb -e POSTGRES_PASSWORD=sonicdb-test-only \
  -e POSTGRES_DB=sonicdb postgres:16-alpine)
ch_id=$(docker run -d --rm --label sonicdb.test=completion \
  -e CLICKHOUSE_USER=sonicdb -e CLICKHOUSE_PASSWORD=sonicdb-test-only \
  --memory=2g --cpus=2 clickhouse/clickhouse-server:26.3-alpine)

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
  echo "Temporary PostgreSQL/ClickHouse did not become ready within 60 seconds." >&2
  exit 1
fi
# pg_isready answers before the init scripts' restart; wait for a real query.
for ((attempt=0; attempt<30; attempt++)); do
  if docker exec "$pg_id" psql -U sonicdb -d sonicdb -Atc 'SELECT 1' >/dev/null 2>&1; then break; fi
  sleep 1
done

SONICDB_TEST_PG_CONTAINER="$pg_id" SONICDB_TEST_CH_CONTAINER="$ch_id" \
  npx vitest run --config vitest.live.config.ts
