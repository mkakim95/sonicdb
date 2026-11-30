use super::PostgresCatalog;

#[tokio::test]
async fn ssh_connections_cannot_fall_back_to_direct_transport() {
    let mut draft = crate::connections::model::example();
    draft.ssh = Some(crate::ssh::model::example());
    draft.host = "127.0.0.1".into();
    draft.port = 1;
    let error = PostgresCatalog::connect(&draft, "secret")
        .await
        .err()
        .expect("An SSH profile without its tunnel must be refused");
    assert!(error.contains("SSH"), "{error}");
}
