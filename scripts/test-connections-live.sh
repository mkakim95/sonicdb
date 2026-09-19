#!/usr/bin/env bash
# Disposable local services only. No existing databases or credentials are read.
set -euo pipefail
cd "$(dirname "$0")/.."
task_dir=$(mktemp -d "${TMPDIR:-/tmp}/nimbledb-connections.XXXXXX")
pg_id=""
ch_id=""
ssh_id=""
net_id=""
cleanup() {
  if [ -n "$pg_id" ]; then docker rm -f "$pg_id" >/dev/null 2>&1 || true; fi
  if [ -n "$ch_id" ]; then docker rm -f "$ch_id" >/dev/null 2>&1 || true; fi
  if [ -n "$ssh_id" ]; then docker rm -f "$ssh_id" >/dev/null 2>&1 || true; fi
  if [ -n "$net_id" ]; then docker network rm "$net_id" >/dev/null 2>&1 || true; fi
  rm -rf "$task_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker info >/dev/null
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$task_dir/server.key" -out "$task_dir/server.crt" \
  -days 1 -subj '/CN=localhost' \
  -addext 'subjectAltName=DNS:localhost,DNS:pg,DNS:ch' \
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

# A bastion, and a private network the databases answer on under names this
# host cannot resolve. A tunnelled test that connects to `pg` has therefore
# proved it went through the bastion; there is no other route to that name.
for octet in 77 78 79 80 81 82; do
  if net_id=$(docker network create --subnet "10.199.$octet.0/24" \
    "nimbledb-test-$$-$octet" 2>/dev/null); then break; fi
  net_id=""
done
if [ -z "$net_id" ]; then
  echo "Could not create a private docker network for the bastion." >&2
  exit 1
fi
docker network connect "$net_id" "$pg_id" --alias pg
docker network connect "$net_id" "$ch_id" --alias ch
export NIMBLEDB_TEST_CH_IP
NIMBLEDB_TEST_CH_IP=$(docker inspect "$ch_id" --format '{{range .NetworkSettings.Networks}}{{if .Aliases}}{{.IPAddress}}{{end}}{{end}}')
# HTTPS is only reachable through the bastion. The certificate names ch, not
# the loopback hop or the IP, so tests prove end-to-end hostname verification.
docker cp "$task_dir/server.crt" "$ch_id:/tmp/server.crt"
docker cp "$task_dir/server.key" "$ch_id:/tmp/server.key"
docker exec "$ch_id" chown clickhouse:clickhouse /tmp/server.crt /tmp/server.key
cat > "$task_dir/clickhouse-ssl.xml" <<'XML'
<clickhouse><https_port>8443</https_port><openSSL><server><certificateFile>/tmp/server.crt</certificateFile><privateKeyFile>/tmp/server.key</privateKeyFile><verificationMode>none</verificationMode><cacheSessions>true</cacheSessions></server></openSSL></clickhouse>
XML
docker cp "$task_dir/clickhouse-ssl.xml" "$ch_id:/etc/clickhouse-server/config.d/test-ssl.xml"
docker restart "$ch_id" >/dev/null
ready=false
for ((attempt=0; attempt<60; attempt++)); do
  if docker exec "$ch_id" clickhouse-client --user nimbledb --password nimbledb-test-only --query 'SELECT 1' >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  echo "Temporary HTTPS ClickHouse did not become ready within 60 seconds." >&2
  exit 1
fi

ssh-keygen -q -t ed25519 -N '' -f "$task_dir/tunnel_key" -C nimbledb-test
ssh-keygen -q -t ed25519 -N 'nimbledb-test-only-passphrase' \
  -f "$task_dir/tunnel_key_encrypted" -C nimbledb-test
chmod 600 "$task_dir/tunnel_key" "$task_dir/tunnel_key_encrypted"
# A second account that logs in by password, so that a password login is
# proved against an account which has no key here to fall back on — and so the
# key account stays publickey-only, which is what proves the two apart.
ssh_password=nimbledb-test-only-ssh-password
ssh_id=$(docker run -d --rm --label nimbledb.test=connections \
  --network "$net_id" -p 127.0.0.1::22 \
  -e PUBKEYS="$(cat "$task_dir/tunnel_key.pub" "$task_dir/tunnel_key_encrypted.pub")" \
  -e SSH_PASSWORD="$ssh_password" \
  alpine:3 sh -c 'apk add --no-cache openssh >/dev/null && ssh-keygen -A \
    && adduser -D -s /sbin/nologin tunnel \
    `# a passwordless account is locked, and sshd refuses a locked account` \
    && sed -i "s/^tunnel:!/tunnel:*/" /etc/shadow \
    && mkdir -p /home/tunnel/.ssh \
    && echo "$PUBKEYS" > /home/tunnel/.ssh/authorized_keys \
    && chown -R tunnel:tunnel /home/tunnel/.ssh && chmod 700 /home/tunnel/.ssh \
    && chmod 600 /home/tunnel/.ssh/authorized_keys \
    && adduser -D -s /sbin/nologin tunnelpw \
    && echo "tunnelpw:$SSH_PASSWORD" | chpasswd \
    `# alpine ships AllowTcpForwarding no; a bastion turns it on deliberately` \
    `# PasswordAuthentication is stated rather than assumed from the image` \
    && exec /usr/sbin/sshd -D -e -o AllowTcpForwarding=yes \
      -o PasswordAuthentication=yes -o PermitEmptyPasswords=no')
NIMBLEDB_TEST_SSH_PORT=$(docker port "$ssh_id" 22/tcp | sed 's/.*://')
ready=false
for ((attempt=0; attempt<60; attempt++)); do
  if ssh-keyscan -p "$NIMBLEDB_TEST_SSH_PORT" -t ed25519 127.0.0.1 \
    > "$task_dir/known_hosts" 2>/dev/null && [ -s "$task_dir/known_hosts" ]; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  echo "The temporary SSH bastion did not become ready within 60 seconds." >&2
  exit 1
fi
export NIMBLEDB_TEST_SSH_PORT
export NIMBLEDB_TEST_SSH_USER=tunnel
export NIMBLEDB_TEST_SSH_KEY="$task_dir/tunnel_key"
export NIMBLEDB_TEST_SSH_KEY_ENCRYPTED="$task_dir/tunnel_key_encrypted"
export NIMBLEDB_TEST_SSH_PASSPHRASE=nimbledb-test-only-passphrase
export NIMBLEDB_TEST_SSH_PASSWORD_USER=tunnelpw
export NIMBLEDB_TEST_SSH_PASSWORD="$ssh_password"
export NIMBLEDB_TEST_SSH_KNOWN_HOSTS="$task_dir/known_hosts"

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

# Native acceptance needs this topology to outlive a test run: the application
# is driven by hand against it. Writing the details out and waiting keeps one
# definition of the bastion instead of a second, drifting copy, and the cleanup
# trap above still removes every container when this exits.
if [ -n "${NIMBLEDB_LIVE_HOLD:-}" ]; then
  {
    echo "NIMBLEDB_TEST_PG_PORT=$NIMBLEDB_TEST_PG_PORT"
    echo "NIMBLEDB_TEST_CH_PORT=$NIMBLEDB_TEST_CH_PORT"
    echo "NIMBLEDB_TEST_CH_IP=$NIMBLEDB_TEST_CH_IP"
    echo "NIMBLEDB_TEST_SSH_PORT=$NIMBLEDB_TEST_SSH_PORT"
    echo "NIMBLEDB_TEST_SSH_USER=$NIMBLEDB_TEST_SSH_USER"
    echo "NIMBLEDB_TEST_SSH_KEY=$NIMBLEDB_TEST_SSH_KEY"
    echo "NIMBLEDB_TEST_SSH_KEY_ENCRYPTED=$NIMBLEDB_TEST_SSH_KEY_ENCRYPTED"
    echo "NIMBLEDB_TEST_SSH_PASSPHRASE=$NIMBLEDB_TEST_SSH_PASSPHRASE"
    echo "NIMBLEDB_TEST_SSH_PASSWORD_USER=$NIMBLEDB_TEST_SSH_PASSWORD_USER"
    echo "NIMBLEDB_TEST_SSH_PASSWORD=$NIMBLEDB_TEST_SSH_PASSWORD"
    echo "NIMBLEDB_TEST_SSH_KNOWN_HOSTS=$NIMBLEDB_TEST_SSH_KNOWN_HOSTS"
    echo "NIMBLEDB_TEST_CA=$NIMBLEDB_TEST_CA"
    echo "NIMBLEDB_TEST_TLS_KEY=$NIMBLEDB_TEST_TLS_KEY"
  } > "$NIMBLEDB_LIVE_HOLD"
  echo "The disposable bastion and databases are up; details in $NIMBLEDB_LIVE_HOLD."
  echo "Everything is removed when this process exits."
  while :; do sleep 5; done
fi

# macOS Keychain check creates/reads/deletes one random NimbleDB entry.
cargo test --manifest-path src-tauri/Cargo.toml --locked "${1:-live_}" -- --ignored --test-threads=1
