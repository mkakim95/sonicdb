//! Regression replays against disposable PostgreSQL engines only.
//! PostgreSQL 16 cases use the existing live runner's isolated server; the
//! PostgreSQL 15 case needs a separate server on SONICDB_TEST_PG15_PORT.

use super::*;
use crate::metadata::objects::{postgres_actions, postgres_catalog, ObjectIdentity, ObjectScope};
use tokio_postgres::NoTls;

async fn client(port_variable: &str) -> Client {
    let port = std::env::var(port_variable).expect("An isolated PostgreSQL test port is required");
    let (client, connection) = tokio_postgres::connect(
        &format!(
            "host=127.0.0.1 port={port} user=sonicdb password=sonicdb-test-only dbname=sonicdb"
        ),
        NoTls,
    )
    .await
    .unwrap();
    tokio::spawn(async move { connection.await.unwrap() });
    client
}

async fn resolve(client: &Client, scope: ObjectScope, kind: MetadataKind, name: &str) -> PgObject {
    let identity = ObjectIdentity::new(kind, name, None, &scope).unwrap();
    postgres_catalog::resolve(client, &scope, &identity)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL 16 on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_regression_unvalidated_domain_checks_replay_with_their_state() {
    let client = client("SONICDB_TEST_PG_PORT").await;
    client.batch_execute(
        "DROP SCHEMA IF EXISTS domain_regression CASCADE; CREATE SCHEMA domain_regression;
         CREATE DOMAIN domain_regression.amount AS integer CONSTRAINT positive CHECK (VALUE > 0);
         ALTER DOMAIN domain_regression.amount ADD CONSTRAINT bounded CHECK (VALUE < 100) NOT VALID;",
    ).await.unwrap();
    let scope = ObjectScope::schema("sonicdb", "domain_regression");
    let object = resolve(&client, scope, MetadataKind::Domain, "amount").await;
    let sql = read(&client, &object).await.unwrap();
    client
        .batch_execute("DROP DOMAIN domain_regression.amount")
        .await
        .unwrap();
    client.batch_execute(&sql).await.unwrap();
    let states = client.query(
        "SELECT conname::text, convalidated FROM pg_constraint WHERE contypid = 'domain_regression.amount'::regtype ORDER BY conname", &[],
    ).await.unwrap();
    let states: Vec<(String, bool)> = states
        .into_iter()
        .map(|row| (row.get(0), row.get(1)))
        .collect();
    assert_eq!(
        states,
        [("bounded".into(), false), ("positive".into(), true)]
    );
    client
        .batch_execute("DROP SCHEMA domain_regression CASCADE")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL 16 on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_regression_trigger_edits_preserve_disabled_state_and_constraint_kind(
) {
    let client = client("SONICDB_TEST_PG_PORT").await;
    client.batch_execute(
        "DROP SCHEMA IF EXISTS trigger_regression CASCADE; CREATE SCHEMA trigger_regression;
         CREATE TABLE trigger_regression.events (id integer);
         CREATE FUNCTION trigger_regression.validate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
         CREATE TRIGGER regular BEFORE INSERT ON trigger_regression.events FOR EACH ROW EXECUTE FUNCTION trigger_regression.validate();
         ALTER TABLE trigger_regression.events DISABLE TRIGGER regular;
         CREATE CONSTRAINT TRIGGER deferred AFTER INSERT ON trigger_regression.events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION trigger_regression.validate();",
    ).await.unwrap();
    let scope = ObjectScope::relation("sonicdb", "trigger_regression", "events");
    let regular = resolve(&client, scope.clone(), MetadataKind::Trigger, "regular").await;
    let definition = read_for_edit(&client, &regular).await.unwrap();
    let sql = postgres_actions::edit_definition(&regular, &definition).unwrap();
    assert!(sql.contains("currently disabled"), "{sql}");
    client.batch_execute(&sql).await.unwrap();
    let state: String = client
        .query_one(
            "SELECT tgenabled::text FROM pg_trigger WHERE oid = $1",
            &[&regular.oid()],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(state, "D");
    let deferred = resolve(&client, scope, MetadataKind::Trigger, "deferred").await;
    let definition = read_for_edit(&client, &deferred).await.unwrap();
    let sql = postgres_actions::edit_definition(&deferred, &definition).unwrap();
    client.batch_execute(&sql).await.unwrap();
    assert!(
        !sql.contains("CREATE OR REPLACE CONSTRAINT TRIGGER"),
        "{sql}"
    );
    let row = client
        .query_one(
            "SELECT tgdeferrable, tginitdeferred FROM pg_trigger WHERE oid = $1",
            &[&deferred.oid()],
        )
        .await
        .unwrap();
    assert!(row.get::<_, bool>(0) && row.get::<_, bool>(1));
    client
        .batch_execute("DROP SCHEMA trigger_regression CASCADE")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL 16 on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_regression_trigger_starter_runs_on_a_view() {
    let client = client("SONICDB_TEST_PG_PORT").await;
    client.batch_execute(
        "DROP SCHEMA IF EXISTS view_trigger_regression CASCADE; CREATE SCHEMA view_trigger_regression;
         CREATE VIEW view_trigger_regression.events AS SELECT 1 AS id;
         CREATE FUNCTION view_trigger_regression.handler() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;",
    ).await.unwrap();
    let sql = postgres_actions::create(
        &ObjectScope::relation("sonicdb", "view_trigger_regression", "events"),
        MetadataKind::Trigger,
    )
    .unwrap()
    .replace("trigger_function_name", "handler");
    client.batch_execute(&sql).await.unwrap();
    let row = client.query_one("SELECT tgtype::integer FROM pg_trigger WHERE tgrelid = 'view_trigger_regression.events'::regclass AND tgname = 'new_trigger'", &[]).await.unwrap();
    let trigger_type: i32 = row.get(0);
    assert_eq!(
        trigger_type & 1,
        0,
        "The view starter must use a statement trigger"
    );
    client
        .batch_execute("DROP SCHEMA view_trigger_regression CASCADE")
        .await
        .unwrap();
}

async fn role_replay(client: &Client, expected_version: std::ops::Range<u32>) {
    client.batch_execute(
        "DROP ROLE IF EXISTS \"regression team member\"; DROP ROLE IF EXISTS \"regression a TO b\";
         CREATE ROLE \"regression team member\" NOLOGIN; CREATE ROLE \"regression a TO b\" NOLOGIN;
         GRANT \"regression a TO b\" TO \"regression team member\" WITH ADMIN OPTION;",
    ).await.unwrap();
    let object = resolve(
        client,
        ObjectScope::server(),
        MetadataKind::Role,
        "regression team member",
    )
    .await;
    assert!(expected_version.contains(&object.base().version));
    let definition = read_for_edit(client, &object).await.unwrap();
    assert_eq!(definition.role_memberships.len(), 1);
    assert_eq!(definition.role_memberships[0].group, "regression a TO b");
    let sql = postgres_actions::edit_definition(&object, &definition).unwrap();
    client.batch_execute(&sql).await.unwrap();
    let revoke = sql
        .lines()
        .find_map(|line| line.strip_prefix("-- REVOKE "))
        .unwrap();
    client
        .batch_execute(&format!("REVOKE {revoke}"))
        .await
        .unwrap();
    let count: i64 = client
        .query_one(
            "SELECT count(*) FROM pg_auth_members WHERE member = $1",
            &[&object.oid()],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(count, 0);
    client
        .batch_execute("DROP ROLE \"regression team member\"")
        .await
        .unwrap();
    client.batch_execute(&definition.sql).await.unwrap();
    let recreated = resolve(
        client,
        ObjectScope::server(),
        MetadataKind::Role,
        "regression team member",
    )
    .await;
    let replayed = read_for_edit(client, &recreated).await.unwrap();
    assert_eq!(replayed.role_memberships, definition.role_memberships);
    client
        .batch_execute("DROP ROLE \"regression team member\"; DROP ROLE \"regression a TO b\"")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL 16 on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_regression_quoted_role_memberships_revoke_and_replay() {
    let client = client("SONICDB_TEST_PG_PORT").await;
    role_replay(&client, 160_000..170_000).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL 15 on SONICDB_TEST_PG15_PORT"]
async fn live_pg15_objects_regression_legacy_memberships_revoke_and_replay() {
    let client = client("SONICDB_TEST_PG15_PORT").await;
    role_replay(&client, 150_000..160_000).await;
}
