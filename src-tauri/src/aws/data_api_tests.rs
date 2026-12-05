use super::*;
use crate::aws::model::{AwsAuthMode, AwsService, AwsSettings};

pub(crate) async fn fixture(
    responses: Vec<(&'static str, &'static str)>,
    check: impl std::future::Future<Output = ()>,
) -> Vec<String> {
    let (url, requests) = super::super::tests::fixture(responses).await;
    api::TEST_ENDPOINT.scope(url, check).await;
    requests.await.unwrap()
}

pub(crate) fn fixture_client(draft: &ConnectionDraft) -> Client<'_> {
    let mut client = Client::new(draft).unwrap();
    client.credentials =
        Some(Credentials::new("TESTKEY".into(), "example".into(), None, None).unwrap());
    client
}

pub(crate) fn fixture_draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.engine = Engine::Redshift;
    draft.redshift_data_api = Some(true);
    draft.aws = Some(AwsSettings {
        service: AwsService::RedshiftServerless,
        auth: AwsAuthMode::Iam,
        region: "us-east-1".into(),
        workgroup_name: "analytics".into(),
        ..Default::default()
    });
    draft
}

#[tokio::test]
async fn uses_the_serverless_target_polls_and_sends_the_result_page_token() {
    let id = "b29ca524-236c-438a-909f-8d686aac48f4";
    let (url, requests) = super::super::tests::fixture(vec![
        ("200 OK", r#"{"Id":"b29ca524-236c-438a-909f-8d686aac48f4"}"#),
        (
            "200 OK",
            r#"{"Status":"FINISHED","HasResultSet":true,"ResultRows":2}"#,
        ),
        (
            "200 OK",
            r#"{"Records":[[{"longValue":9223372036854775807},{"doubleValue":"-Infinity"}]],"NextToken":"more"}"#,
        ),
        ("200 OK", r#"{"Records":[[{"isNull":true}]]}"#),
        ("200 OK", r#"{"Status":true}"#),
    ])
    .await;
    let draft = fixture_draft();
    let mut client = fixture_client(&draft);
    api::TEST_ENDPOINT
        .scope(url, async {
        assert_eq!(client.execute("SELECT 1", id).await.unwrap(), id);
            let status = client.describe(id).await.unwrap();
            assert!(matches!(status.status, Status::Finished));
            assert_eq!(status.result_rows, Some(2));
            let page = client.result(id, None).await.unwrap();
            assert!(matches!(page.records[0][0], Field::LongValue(i64::MAX)));
        assert!(matches!(&page.records[0][1], Field::DoubleValue(value) if value.to_string() == "-Infinity"));
            let next = client.result(id, page.next_token.as_deref()).await.unwrap();
            assert!(matches!(next.records[0][0], Field::IsNull(true)));
            assert!(client.cancel(id).await.unwrap());
        })
        .await;
    let requests = requests.await.unwrap();
    assert!(requests[0].contains("x-amz-target: RedshiftData.ExecuteStatement"));
    assert!(requests[0].contains(r#""WorkgroupName":"analytics""#));
    assert!(!requests[0].contains("DbUser"));
    assert!(requests[1].contains("x-amz-target: RedshiftData.DescribeStatement"));
    assert!(requests[3].contains(r#""NextToken":"more""#));
    assert!(requests[4].contains("x-amz-target: RedshiftData.CancelStatement"));
}
