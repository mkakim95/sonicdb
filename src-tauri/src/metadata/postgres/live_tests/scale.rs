use super::{fixture_client, live_draft};
use crate::metadata::{
    model::{Expansion, MAX_CHILDREN, MAX_SEARCH_HITS},
    postgres::PostgresCatalog,
};

/// Timings are evidence, not a UI latency gate: they come from a debug test
/// process. What is asserted is that every level stays bounded no matter how
/// large the schema is, which is what keeps the tree usable.
fn report(engine: &str, body: serde_json::Value) {
    if let Ok(directory) = std::env::var("SONICDB_METADATA_OUTPUT") {
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            std::path::Path::new(&directory).join(format!("{engine}.json")),
            serde_json::to_vec_pretty(&body).unwrap(),
        )
        .unwrap();
    }
    println!("SONICDB_METADATA {}", serde_json::to_string(&body).unwrap());
}

/// Milliseconds for five repetitions, as median and worst case.
fn timings(samples: &mut [f64]) -> serde_json::Value {
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let max = samples[samples.len() - 1];
    assert!(max < 5_000.0, "an expansion took {max} ms");
    serde_json::json!({ "p50": samples[samples.len() / 2], "max": max })
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_large_schema_expansion_stays_bounded() {
    let Ok(scale) = std::env::var("SONICDB_METADATA_SCALE") else {
        return;
    };
    let tables: usize = scale.parse().unwrap_or(4_000);
    const CHUNK: usize = 500;
    let draft = live_draft();
    let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    // Building the fixture is not measured; only reading it is.
    let (fixture, _task) = fixture_client(&draft).await;
    fixture
        .batch_execute("DROP SCHEMA IF EXISTS scale_probe CASCADE; CREATE SCHEMA scale_probe;")
        .await
        .unwrap();
    // In chunks, because one transaction touching every table exhausts the
    // lock table long before the catalog notices. That is a property of the
    // fixture, not of reading it.
    for start in (1..=tables).step_by(CHUNK) {
        let end = (start + CHUNK - 1).min(tables);
        fixture
            .batch_execute(&format!(
                "DO $$ BEGIN FOR i IN {start}..{end} LOOP EXECUTE format(\
                     'CREATE TABLE scale_probe.t_%s (id bigint, label text, amount numeric, \
                     created_at timestamptz)', i); END LOOP; END $$;"
            ))
            .await
            .unwrap();
    }
    fixture
        .batch_execute(
            "DO $$ DECLARE cols text; BEGIN \
                 SELECT string_agg(format('c_%s integer', g), ', ') INTO cols \
                 FROM generate_series(1, 1500) g; \
                 EXECUTE format('CREATE TABLE scale_probe.wide (%s)', cols); END $$;",
        )
        .await
        .unwrap();
    fixture
        .batch_execute(
            "DO $$ BEGIN FOR i IN 1..40 LOOP \
                 EXECUTE format('DROP SCHEMA IF EXISTS scale_ns_%s CASCADE', i); \
                 EXECUTE format('CREATE SCHEMA scale_ns_%s', i); END LOOP; END $$;",
        )
        .await
        .unwrap();

    let mut namespaces = Vec::new();
    let mut relations = Vec::new();
    let mut columns = Vec::new();
    let mut search = Vec::new();
    let mut namespace_count = 0;
    for _ in 0..5 {
        let start = std::time::Instant::now();
        let (nodes, truncated) = catalog
            .children(&Expansion::Namespaces {
                database: "sonicdb".into(),
            })
            .await
            .unwrap();
        namespaces.push(start.elapsed().as_secs_f64() * 1000.0);
        assert!(!truncated);
        namespace_count = nodes.len();

        let start = std::time::Instant::now();
        let (nodes, truncated) = catalog
            .children(&Expansion::Relations {
                database: Some("sonicdb".into()),
                namespace: "scale_probe".into(),
            })
            .await
            .unwrap();
        relations.push(start.elapsed().as_secs_f64() * 1000.0);
        // The cap is what bounds the tree, not the size of the schema.
        assert_eq!(nodes.len(), MAX_CHILDREN);
        assert!(truncated);

        let start = std::time::Instant::now();
        let (nodes, truncated) = catalog
            .children(&Expansion::Columns {
                database: Some("sonicdb".into()),
                namespace: "scale_probe".into(),
                relation: "wide".into(),
            })
            .await
            .unwrap();
        columns.push(start.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(nodes.len(), MAX_CHILDREN);
        assert!(truncated);

        let start = std::time::Instant::now();
        let found = catalog.search("c_1", &[], false, false).await.unwrap();
        search.push(start.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(found.hits.len(), MAX_SEARCH_HITS);
        assert!(found.truncated);
    }
    // Expanding the root reads namespaces alone: thousands of tables exist,
    // and none of them is in the reply.
    assert!((41..MAX_CHILDREN).contains(&namespace_count));

    report(
        "postgres",
        serde_json::json!({
            "engine": "postgresql",
            "namespaces": namespace_count,
            "tablesInLargestNamespace": tables + 1,
            "columnsInWidestTable": 1500,
            "perNodeCap": MAX_CHILDREN,
            "searchHitCap": MAX_SEARCH_HITS,
            "namespacesMs": timings(&mut namespaces),
            "relationsMs": timings(&mut relations),
            "columnsMs": timings(&mut columns),
            "searchMs": timings(&mut search),
        }),
    );

    for start in (1..=tables).step_by(CHUNK) {
        let end = (start + CHUNK - 1).min(tables);
        fixture
            .batch_execute(&format!(
                "DO $$ BEGIN FOR i IN {start}..{end} LOOP \
                     EXECUTE format('DROP TABLE scale_probe.t_%s', i); END LOOP; END $$;"
            ))
            .await
            .unwrap();
    }
    fixture
        .batch_execute(
            "DROP SCHEMA scale_probe CASCADE; \
                 DO $$ BEGIN FOR i IN 1..40 LOOP \
                 EXECUTE format('DROP SCHEMA scale_ns_%s CASCADE', i); END LOOP; END $$;",
        )
        .await
        .unwrap();
}
