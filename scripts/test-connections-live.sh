#!/usr/bin/env bash
# Disposable databases and bastion; full mode also tests temporary Keychain entries.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=all
case "${1:-}" in
  --server) mode=server; shift ;;
  --all) shift ;;
  --keychain)
    if [ "$#" -ne 1 ]; then
      echo "Usage: bash scripts/test-connections-live.sh --keychain" >&2
      exit 2
    fi
    exec bash scripts/test-keychain-live.sh
    ;;
  --help)
    echo "Usage: bash scripts/test-connections-live.sh [--server|--all] [filter]"
    echo "       bash scripts/test-connections-live.sh --keychain"
    exit 0
    ;;
  -*)
    echo "Unknown live-runner option: $1" >&2
    exit 2
    ;;
esac
if [ "$#" -gt 1 ]; then
  echo "Usage: bash scripts/test-connections-live.sh [--server|--all] [filter]" >&2
  exit 2
fi
filter=${1:-live_}
task_dir=$(mktemp -d "${TMPDIR:-/tmp}/sonicdb-connections.XXXXXX")
pg_id=""
pg15_id=""
ch_id=""
ssh_id=""
net_id=""
cleanup() {
  if [ -n "$pg_id" ]; then docker rm -fv "$pg_id" >/dev/null 2>&1 || true; fi
  if [ -n "$pg15_id" ]; then docker rm -fv "$pg15_id" >/dev/null 2>&1 || true; fi
  if [ -n "$ch_id" ]; then docker rm -fv "$ch_id" >/dev/null 2>&1 || true; fi
  if [ -n "$ssh_id" ]; then docker rm -fv "$ssh_id" >/dev/null 2>&1 || true; fi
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
# A separate CA signs client identities; server-only EKU certificates must not
# accidentally be reused as client-auth trust anchors.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=SonicDB client CA' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -keyout "$task_dir/client-ca.key" -out "$task_dir/client-ca.crt" 2>>"$task_dir/openssl.log"
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=client_identity' \
  -keyout "$task_dir/client.key" -out "$task_dir/client.csr" 2>>"$task_dir/openssl.log"
printf 'extendedKeyUsage=clientAuth\n' > "$task_dir/client.ext"
openssl x509 -req -in "$task_dir/client.csr" -CA "$task_dir/client-ca.crt" \
  -CAkey "$task_dir/client-ca.key" -CAcreateserial -days 1 \
  -extfile "$task_dir/client.ext" -out "$task_dir/client.crt" 2>>"$task_dir/openssl.log"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=client_identity' \
  -addext 'extendedKeyUsage=clientAuth' -keyout "$task_dir/untrusted-client.key" \
  -out "$task_dir/untrusted-client.crt" 2>>"$task_dir/openssl.log"
chmod 600 "$task_dir/client.key" "$task_dir/untrusted-client.key"


pg_id=$(docker run -d --rm --label sonicdb.test=connections \
  -p 127.0.0.1::5432 -e POSTGRES_USER=sonicdb \
  -e POSTGRES_PASSWORD=sonicdb-test-only -e POSTGRES_DB=sonicdb postgres:16-alpine \
  -c shared_preload_libraries=pg_stat_statements)
ch_id=$(docker run -d --rm --label sonicdb.test=connections \
  -p 127.0.0.1::8123 -p 127.0.0.1::8443 -e CLICKHOUSE_USER=sonicdb \
  -e CLICKHOUSE_PASSWORD=sonicdb-test-only \
  -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 --memory=2g --cpus=2 \
  clickhouse/clickhouse-server:26.3-alpine)

ready=false
for ((attempt=0; attempt<60; attempt++)); do
  if docker exec "$pg_id" psql -U sonicdb -d sonicdb -Atc 'SELECT 1' >/dev/null 2>&1 \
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

# The version-gated role replay test requires its own older engine. The same
# server has no preloaded library, which the query statistics test relies on.
pg15_role_test=metadata::objects::postgres_definition::live_postgres_regression_tests::live_pg15_objects_regression_legacy_memberships_revoke_and_replay
pg15_statistics_test=metadata::diagnostics::live_tests::live_pg15_statistics_report_an_unloaded_extension
if [[ "$pg15_role_test" == *"$filter"* || "$pg15_statistics_test" == *"$filter"* ]]; then
  pg15_id=$(docker run -d --rm --label sonicdb.test=connections \
    -p 127.0.0.1::5432 -e POSTGRES_USER=sonicdb \
    -e POSTGRES_PASSWORD=sonicdb-test-only -e POSTGRES_DB=sonicdb postgres:15-alpine)
  ready=false
  for ((attempt=0; attempt<60; attempt++)); do
    if docker exec "$pg15_id" psql -U sonicdb -d sonicdb -Atc 'SELECT 1' >/dev/null 2>&1; then
      ready=true
      break
    fi
    sleep 1
  done
  if [ "$ready" != true ]; then
    echo "Temporary PostgreSQL 15 did not become ready within 60 seconds." >&2
    exit 1
  fi
  export SONICDB_TEST_PG15_PORT
  SONICDB_TEST_PG15_PORT=$(docker port "$pg15_id" 5432/tcp | sed 's/.*://')
fi

# A bastion, and a private network the databases answer on under names this
# host cannot resolve. A tunnelled test that connects to `pg` has therefore
# proved it went through the bastion; there is no other route to that name.
for octet in 77 78 79 80 81 82; do
  net_name="sonicdb-test-$$-$octet"
  if net_id=$(docker network create --subnet "10.199.$octet.0/24" \
    "$net_name" 2>/dev/null); then break; fi
  net_id=""
done
if [ -z "$net_id" ]; then
  echo "Could not create a private docker network for the bastion." >&2
  exit 1
fi
docker network connect "$net_id" "$pg_id" --alias pg
docker network connect "$net_id" "$ch_id" --alias ch
export SONICDB_TEST_CH_IP
SONICDB_TEST_CH_IP=$(docker inspect "$ch_id" --format "{{(index .NetworkSettings.Networks \"$net_name\").IPAddress}}")
# HTTPS is only reachable through the bastion. The certificate names ch, not
# the loopback hop or the IP, so tests prove end-to-end hostname verification.
docker cp "$task_dir/server.crt" "$ch_id:/tmp/server.crt"
docker cp "$task_dir/server.key" "$ch_id:/tmp/server.key"
docker cp "$task_dir/client-ca.crt" "$ch_id:/tmp/client-ca.crt"
docker exec "$ch_id" chown clickhouse:clickhouse /tmp/server.crt /tmp/server.key
cat > "$task_dir/clickhouse-ssl.xml" <<'XML'
<clickhouse><https_port>8443</https_port><openSSL><server><certificateFile>/tmp/server.crt</certificateFile><privateKeyFile>/tmp/server.key</privateKeyFile><caConfig>/tmp/client-ca.crt</caConfig><verificationMode>relaxed</verificationMode><cacheSessions>true</cacheSessions></server></openSSL></clickhouse>
XML
docker cp "$task_dir/clickhouse-ssl.xml" "$ch_id:/etc/clickhouse-server/config.d/test-ssl.xml"
# Configuration-managed objects for the object-browser tests: an executable
# function, a file dictionary and a file user, plus a server that would display
# secrets if a request did not hide them. They live only in this container.
cat > "$task_dir/object_function.xml" <<'XML'
<functions><function><type>executable</type><name>object_executable</name><return_type>String</return_type><argument><type>String</type><name>value</name></argument><format>TabSeparated</format><command>object_executable.sh</command></function></functions>
XML
printf '#!/bin/sh\ncat\n' > "$task_dir/object_executable.sh"
cat > "$task_dir/object_config_dictionary.xml" <<'XML'
<dictionaries><dictionary><name>object_config_dictionary</name><source><clickhouse><db>default</db><table>object_source</table><user>sonicdb</user><password>sonicdb-test-only</password></clickhouse></source><lifetime>0</lifetime><layout><flat/></layout><structure><id><name>id</name></id><attribute><name>label</name><type>String</type><null_value></null_value></attribute></structure></dictionary></dictionaries>
XML
cat > "$task_dir/object-config.xml" <<'XML'
<clickhouse><users><object_config_user><password>fixture-only</password><networks><ip>::/0</ip></networks><profile>default</profile><quota>default</quota><grants><query>GRANT ALL ON *.*</query></grants></object_config_user></users></clickhouse>
XML
docker exec "$ch_id" mkdir -p /var/lib/clickhouse/user_scripts
docker cp "$task_dir/object_function.xml" "$ch_id:/etc/clickhouse-server/object_function.xml"
docker cp "$task_dir/object_config_dictionary.xml" "$ch_id:/etc/clickhouse-server/object_config_dictionary.xml"
docker cp "$task_dir/object_executable.sh" "$ch_id:/var/lib/clickhouse/user_scripts/object_executable.sh"
printf '%s\n' '<clickhouse><display_secrets_in_show_and_select>1</display_secrets_in_show_and_select></clickhouse>' > "$task_dir/object-secrets.xml"
docker cp "$task_dir/object-config.xml" "$ch_id:/etc/clickhouse-server/users.d/object-config.xml"
docker cp "$task_dir/object-secrets.xml" "$ch_id:/etc/clickhouse-server/config.d/object-secrets.xml"
docker exec "$ch_id" sh -c 'chmod 755 /var/lib/clickhouse/user_scripts/object_executable.sh && chown -R clickhouse:clickhouse /var/lib/clickhouse/user_scripts /etc/clickhouse-server/object_function.xml /etc/clickhouse-server/object_config_dictionary.xml /etc/clickhouse-server/users.d/object-config.xml /etc/clickhouse-server/config.d/object-secrets.xml'
docker restart "$ch_id" >/dev/null
ready=false
for ((attempt=0; attempt<60; attempt++)); do
  if docker exec "$ch_id" clickhouse-client --user sonicdb --password sonicdb-test-only --query 'SELECT 1' >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  echo "Temporary HTTPS ClickHouse did not become ready within 60 seconds." >&2
  exit 1
fi

ssh-keygen -q -t ed25519 -N '' -f "$task_dir/tunnel_key" -C sonicdb-test
ssh-keygen -q -t ed25519 -N 'sonicdb-test-only-passphrase' \
  -f "$task_dir/tunnel_key_encrypted" -C sonicdb-test
chmod 600 "$task_dir/tunnel_key" "$task_dir/tunnel_key_encrypted"
# A second account that logs in by password, so that a password login is
# proved against an account which has no key here to fall back on — and so the
# key account stays publickey-only, which is what proves the two apart.
ssh_password=sonicdb-test-only-ssh-password
ssh_id=$(docker run -d --rm --label sonicdb.test=connections \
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
SONICDB_TEST_SSH_PORT=$(docker port "$ssh_id" 22/tcp | sed 's/.*://')
ready=false
for ((attempt=0; attempt<360; attempt++)); do
  if ssh-keyscan -p "$SONICDB_TEST_SSH_PORT" -t ed25519 127.0.0.1 \
    > "$task_dir/known_hosts" 2>/dev/null && [ -s "$task_dir/known_hosts" ]; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  echo "The temporary SSH bastion did not become ready within 360 seconds." >&2
  exit 1
fi
export SONICDB_TEST_SSH_PORT
export SONICDB_TEST_SSH_USER=tunnel
export SONICDB_TEST_SSH_KEY="$task_dir/tunnel_key"
export SONICDB_TEST_SSH_KEY_ENCRYPTED="$task_dir/tunnel_key_encrypted"
export SONICDB_TEST_SSH_PASSPHRASE=sonicdb-test-only-passphrase
export SONICDB_TEST_SSH_PASSWORD_USER=tunnelpw
export SONICDB_TEST_SSH_PASSWORD="$ssh_password"
export SONICDB_TEST_SSH_KNOWN_HOSTS="$task_dir/known_hosts"

docker exec "$ch_id" clickhouse-client --user sonicdb --password sonicdb-test-only \
  --query "CREATE USER client_identity IDENTIFIED WITH ssl_certificate CN 'client_identity'"
docker exec "$ch_id" clickhouse-client --user sonicdb --password sonicdb-test-only \
  --query "GRANT SELECT ON *.* TO client_identity"

docker cp "$task_dir/client-ca.crt" "$pg_id:/tmp/client-ca.crt"
docker exec "$pg_id" psql -U sonicdb -d sonicdb -c 'CREATE ROLE client_identity LOGIN' >/dev/null
docker exec "$pg_id" sh -c 'sed -i "1i hostssl all client_identity 0.0.0.0/0 cert" "$PGDATA/pg_hba.conf"'
docker cp "$task_dir/server.crt" "$pg_id:/tmp/server.crt"
docker cp "$task_dir/server.key" "$pg_id:/tmp/server.key"
docker exec "$pg_id" chown postgres:postgres /tmp/server.key /tmp/server.crt
for sql in \
  "ALTER SYSTEM SET ssl_cert_file = '/tmp/server.crt'" \
  "ALTER SYSTEM SET ssl_key_file = '/tmp/server.key'" \
  "ALTER SYSTEM SET ssl_ca_file = '/tmp/client-ca.crt'" \
  "ALTER SYSTEM SET ssl = 'on'" \
  'SELECT pg_reload_conf()'; do
  docker exec "$pg_id" psql -U sonicdb -d sonicdb -c "$sql" >/dev/null
done

export SONICDB_TEST_PG_PORT
export SONICDB_TEST_CH_PORT
export SONICDB_TEST_CA="$task_dir/server.crt"
export SONICDB_TEST_TLS_KEY="$task_dir/server.key"
export SONICDB_TEST_CLIENT_CERT="$task_dir/client.crt"
export SONICDB_TEST_CLIENT_KEY="$task_dir/client.key"
export SONICDB_TEST_UNTRUSTED_CLIENT_CERT="$task_dir/untrusted-client.crt"
export SONICDB_TEST_UNTRUSTED_CLIENT_KEY="$task_dir/untrusted-client.key"
export SONICDB_TEST_CH_TLS_PORT
SONICDB_TEST_CH_TLS_PORT=$(docker port "$ch_id" 8443/tcp | sed 's/.*://')
SONICDB_TEST_PG_PORT=$(docker port "$pg_id" 5432/tcp | sed 's/.*://')
SONICDB_TEST_CH_PORT=$(docker port "$ch_id" 8123/tcp | sed 's/.*://')

# Native acceptance needs this topology to outlive a test run: the application
# is driven by hand against it. Writing the details out and waiting keeps one
# definition of the bastion instead of a second, drifting copy, and the cleanup
# trap above still removes every container when this exits.
if [ -n "${SONICDB_LIVE_HOLD:-}" ]; then
  {
    echo "SONICDB_TEST_PG_PORT=$SONICDB_TEST_PG_PORT"
    echo "SONICDB_TEST_CH_PORT=$SONICDB_TEST_CH_PORT"
    echo "SONICDB_TEST_CH_IP=$SONICDB_TEST_CH_IP"
    echo "SONICDB_TEST_SSH_PORT=$SONICDB_TEST_SSH_PORT"
    echo "SONICDB_TEST_SSH_USER=$SONICDB_TEST_SSH_USER"
    echo "SONICDB_TEST_SSH_KEY=$SONICDB_TEST_SSH_KEY"
    echo "SONICDB_TEST_SSH_KEY_ENCRYPTED=$SONICDB_TEST_SSH_KEY_ENCRYPTED"
    echo "SONICDB_TEST_SSH_PASSPHRASE=$SONICDB_TEST_SSH_PASSPHRASE"
    echo "SONICDB_TEST_SSH_PASSWORD_USER=$SONICDB_TEST_SSH_PASSWORD_USER"
    echo "SONICDB_TEST_SSH_PASSWORD=$SONICDB_TEST_SSH_PASSWORD"
    echo "SONICDB_TEST_SSH_KNOWN_HOSTS=$SONICDB_TEST_SSH_KNOWN_HOSTS"
    echo "SONICDB_TEST_CA=$SONICDB_TEST_CA"
    echo "SONICDB_TEST_TLS_KEY=$SONICDB_TEST_TLS_KEY"
  } > "$SONICDB_LIVE_HOLD"
  echo "The disposable bastion and databases are up; details in $SONICDB_LIVE_HOLD."
  echo "Everything is removed when this process exits."
  while :; do sleep 5; done
fi

bash scripts/run-live-tests.sh "$mode" "$filter"
