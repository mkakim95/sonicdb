use super::tests::serve;
use super::*;

#[test]
fn metadata_comments_keep_every_line_boundary_commented() {
    for separator in ["\n", "\r\n", "\r"] {
        let title = format!("Dictionary safe{separator}DROP TABLE important;");
        let value = format!("/etc/dict.xml{separator}DROP USER admin;");
        let sql = metadata_comment(&title, &[("File", &value)]);
        assert!(
            sql.split(['\n', '\r'])
                .filter(|line| !line.is_empty())
                .all(|line| line.starts_with("--")),
            "{sql:?}"
        );
        let scope = ObjectScope::database(&format!("shop{separator}DROP TABLE important;"));
        let sql = create(&scope, MetadataKind::Dictionary).unwrap();
        let header = sql.split("CREATE DICTIONARY").next().unwrap();
        assert!(
            header
                .split(['\n', '\r'])
                .filter(|line| !line.is_empty())
                .all(|line| line.starts_with("--")),
            "{header:?}"
        );
    }
}

#[tokio::test]
async fn access_entity_capabilities_follow_directory_type_and_readonly_parameters() {
    // Changing capability derivation back to the configured storage name
    // would disable renamed SQL storage and enable a deceptive config name.
    let body = "[\"alice\",\"sql_users\",\"local_directory\",0]\n[\"bob\",\"local_directory\",\"users_xml\",0]\n[\"carol\",\"replicated\",\"local_directory\",1]\n[\"dave\",\"local_directory\",\"\",0]\n";
    let (draft, server) = serve(vec![("200 OK", body.into())]).await;
    let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
    let (nodes, _) = catalog
        .object_children(&ObjectScope::server(), ObjectGroup::Users)
        .await
        .unwrap();
    let requests = server.await.unwrap();
    let capabilities: Vec<_> = nodes
        .iter()
        .map(|node| node.capabilities.as_ref().unwrap().edit_sql)
        .collect();
    assert_eq!(capabilities, [true, false, false, false]);
    assert!(requests[0].contains("system.user_directories"));
}

#[test]
fn configuration_dictionaries_have_a_distinct_server_identity_and_no_create_action() {
    let root = groups(&Expansion::Databases);
    let group = root
        .iter()
        .find(|node| node.name == "dictionaries")
        .expect("server dictionary group");
    assert!(group.capabilities.as_ref().unwrap().create_kinds.is_empty());
    let scope = ObjectScope::server();
    let identity = ObjectIdentity::new(MetadataKind::Dictionary, "lookup", None, &scope).unwrap();
    let config = NodeId::Object {
        scope: scope.clone(),
        identity: identity.clone(),
    }
    .try_encode()
    .unwrap();
    let sql = NodeId::Object {
        scope: ObjectScope::database("shop"),
        identity: identity.clone(),
    }
    .try_encode()
    .unwrap();
    assert_ne!(config, sql);
    assert_eq!(
        NodeId::parse(&config).unwrap(),
        NodeId::Object { scope, identity }
    );
    assert!(create_target(&NodeId::parse(&group.id).unwrap(), None).is_err());
}

#[tokio::test]
async fn configuration_dictionary_search_uses_the_last_slot_with_a_revealable_hit() {
    let (draft, server) = serve(vec![
        ("200 OK", String::new()),
        ("200 OK", String::new()),
        ("200 OK", String::new()),
        (
            "200 OK",
            "[\"\",\"lookup\"]\n[\"shop\",\"lookup\"]\n".into(),
        ),
    ])
    .await;
    let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
    let found = super::super::search::clickhouse_objects(&catalog, "lookup", 1).await;
    server.await.unwrap();
    assert_eq!(found.hits.len(), 1);
    assert!(found.truncated);
    assert!(found.failures.is_empty());
    let hit = &found.hits[0];
    assert_eq!(hit.path.len(), 2);
    assert_eq!(hit.kind, MetadataKind::Dictionary);
    assert!(
        matches!(NodeId::parse(&hit.path[0]).unwrap(), NodeId::ObjectGroup {scope, group: ObjectGroup::Dictionaries} if scope == ObjectScope::server())
    );
}

#[tokio::test]
async fn dictionary_resolution_is_exactly_scoped_without_a_configuration_fallback() {
    let (draft, server) = serve(vec![("200 OK", "[\"uuid\",\"uuid\"]\n".into())]).await;
    let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
    let id = NodeId::Object {
        scope: ObjectScope::database("shop"),
        identity: ObjectIdentity {
            kind: MetadataKind::Dictionary,
            name: "lookup".into(),
            signature: None,
        },
    };
    assert_eq!(catalog.resolve(&id).await.unwrap().origin, Origin::Sql);
    let requests = server.await.unwrap();
    let request = &requests[0];
    assert!(
        !request.contains("+OR+database+") && !request.contains(" OR database "),
        "{request}"
    );
}

#[tokio::test]
async fn dictionary_engine_relations_resolve_without_an_engine_exclusion() {
    let (draft, server) = serve(vec![("200 OK", "[\"Dictionary\"]\n".into())]).await;
    let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
    let id = NodeId::Relation {
        database: None,
        namespace: "shop".into(),
        relation: "dict_table".into(),
    };
    assert_eq!(
        catalog.resolve(&id).await.unwrap().identity.kind,
        MetadataKind::Table
    );
    let requests = server.await.unwrap();
    assert!(
        !requests[0].contains("engine+%21%3D+%27Dictionary%27"),
        "{}",
        requests[0]
    );
    assert!(
        requests[0].contains("OR startsWith(create_table_query, 'CREATE TABLE')"),
        "{}",
        requests[0]
    );
}

#[tokio::test]
async fn clickhouse_refuses_postgres_schema_object_ids() {
    let (draft, server) = serve(vec![("200 OK", "[\"SQLUserDefined\"]\n".into())]).await;
    let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
    let scope = ObjectScope::schema("shop", "public");
    let identity =
        ObjectIdentity::new(MetadataKind::Function, "lookup", Some("".into()), &scope).unwrap();
    let result = catalog.resolve(&NodeId::Object { scope, identity }).await;
    server.abort();
    assert!(
        result.is_err(),
        "a schema identity must never resolve a server-wide function"
    );
}

#[tokio::test]
async fn readonly_sql_storage_keeps_real_ddl_while_blocking_mutations() {
    let (draft, server) = serve(vec![
        ("200 OK", "[\"sql_users\",\"local_directory\",1]\n".into()),
        (
            "200 OK",
            "[\"CREATE USER carol IDENTIFIED WITH no_password\"]\n".into(),
        ),
    ])
    .await;
    let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
    let scope = ObjectScope::server();
    let identity = ObjectIdentity::new(MetadataKind::User, "carol", None, &scope).unwrap();
    let object = catalog
        .resolve(&NodeId::Object { scope, identity })
        .await
        .unwrap();
    let capabilities = capabilities(&object);
    assert!(capabilities.show_ddl && !capabilities.edit_sql && !capabilities.drop_sql);
    assert!(drop_sql(&object).is_err());
    let sql = catalog.definition(&object).await.unwrap();
    server.abort();
    assert!(
        sql.contains("CREATE USER carol IDENTIFIED WITH no_password;"),
        "{sql}"
    );
}

#[test]
fn only_merge_tree_engines_open_in_the_designer() {
    for (engine, designable) in [
        ("MergeTree", true),
        ("ReplacingMergeTree", true),
        ("ReplicatedAggregatingMergeTree", true),
        ("Log", false),
        ("Memory", false),
        ("MaterializedView", false),
        ("View", false),
        ("Distributed", false),
    ] {
        assert_eq!(
            relation_capabilities(engine).design_table,
            designable,
            "{engine}"
        );
    }
}
