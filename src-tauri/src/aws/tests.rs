use super::{
    api,
    model::{AwsAuthMode, AwsService, AwsSettings},
    Credentials,
};
use crate::connections::model::{example, Engine};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub(super) async fn fixture(
    responses: Vec<(&'static str, &'static str)>,
) -> (String, tokio::task::JoinHandle<Vec<String>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let mut requests = Vec::new();
        for (status, body) in responses {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut input = Vec::new();
            let mut packet = [0; 4096];
            let header_end = loop {
                let size = socket.read(&mut packet).await.unwrap();
                assert!(size > 0 && input.len() < 65536);
                input.extend_from_slice(&packet[..size]);
                if let Some(index) = input.windows(4).position(|part| part == b"\r\n\r\n") {
                    break index + 4;
                }
            };
            let header = std::str::from_utf8(&input[..header_end])
                .unwrap()
                .to_ascii_lowercase();
            let size: usize = header
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .map_or(0, |n| n.trim().parse().unwrap());
            while input.len() < header_end + size {
                let count = socket.read(&mut packet).await.unwrap();
                assert!(count > 0);
                input.extend_from_slice(&packet[..count]);
            }
            requests.push(String::from_utf8(input).unwrap());
            socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        }
        requests
    });
    (endpoint, task)
}

#[tokio::test]
async fn api_errors_identify_the_request_without_showing_response_messages() {
    let responses = vec![
        ("403 Forbidden\r\nx-amzn-requestid: req-123", r#"{"__type":"aws#AccessDeniedException","message":"private detail"}"#),
        ("400 Bad Request", "<ErrorResponse><Error><Code>ExpiredToken</Code><Message>private detail</Message></Error><RequestId>xml-456</RequestId></ErrorResponse>"),
        ("400 Bad Request", r#"{"code":"private detail","requestId":"private detail"}"#),
    ];
    let (endpoint, requests) = fixture(responses).await;
    let client = api::client().unwrap();
    for (code, id) in [
        ("AccessDeniedException", "req-123"),
        ("ExpiredToken", "xml-456"),
        ("HTTP 400", "service settings"),
    ] {
        let error = api::receive(client.get(&endpoint)).await.unwrap_err();
        assert!(error.contains(code) && error.contains(id), "{error}");
        assert!(!error.contains("private detail"));
    }
    requests.await.unwrap();
}

#[test]
fn recognizes_aws_database_endpoints_without_accepting_lookalike_domains() {
    let cases = [
        (
            "db.abcd.us-east-1.rds.amazonaws.com",
            AwsService::RdsPostgres,
            "us-east-1",
            "db",
        ),
        (
            "db.cluster-ro-abcd.eu-west-2.rds.amazonaws.com",
            AwsService::AuroraPostgres,
            "eu-west-2",
            "db",
        ),
        (
            "db.abcd.us-gov-west-1.redshift.amazonaws.com",
            AwsService::RedshiftProvisioned,
            "us-gov-west-1",
            "db",
        ),
        (
            "db.123456789012.cn-north-1.redshift-serverless.amazonaws.com.cn",
            AwsService::RedshiftServerless,
            "cn-north-1",
            "db",
        ),
    ];
    for (host, service, region, name) in cases {
        assert_eq!(super::model::endpoint(host), Some((service, region, name)));
        assert!(super::model::endpoint(&format!("{host}.example")).is_none());
    }
}

#[test]
fn expiration_uses_a_proactive_refresh_margin() {
    assert!(super::fresh(None));
    let now = jiff::Timestamp::now().as_second();
    assert!(!super::fresh(Some(
        jiff::Timestamp::from_second(now + 119).unwrap()
    )));
    assert!(super::fresh(Some(
        jiff::Timestamp::from_second(now + 240).unwrap()
    )));
}

#[tokio::test]
async fn rds_iam_signs_for_the_database_endpoint_through_a_remapped_port() {
    let mut draft_json = serde_json::to_value(example()).unwrap();
    draft_json["endpointHostname"] = "warehouse.cluster-abc.us-east-1.rds.amazonaws.com".into();
    draft_json["iamEndpointPort"] = 5432.into();
    draft_json["port"] = 15432.into();
    let mut draft: crate::connections::model::ConnectionDraft =
        serde_json::from_value(draft_json).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    draft.id = Some(id.clone());
    draft.aws = Some(AwsSettings {
        service: AwsService::AuroraPostgres,
        auth: AwsAuthMode::Iam,
        profile: "test-endpoint".into(),
        ..Default::default()
    });
    let slot = super::state()
        .aws
        .slot(&id, "us-east-1|test-endpoint".into())
        .unwrap();
    *slot.lock().await =
        Some(Credentials::new("EXAMPLE".into(), "test-secret".into(), None, None).unwrap());

    draft.validate().unwrap();
    let auth = super::db_auth(&draft, "").await.unwrap();
    assert!(auth
        .password
        .starts_with("warehouse.cluster-abc.us-east-1.rds.amazonaws.com:5432/?Action=connect&"));
    assert!(auth.password.contains("%2Fus-east-1%2Frds-db%2F"));

    // With the same saved profile, a changed signing endpoint needs a new token.
    draft.endpoint_hostname = Some("reader.cluster-abc.us-east-1.rds.amazonaws.com".into());
    draft.iam_endpoint_port = None;
    let auth = super::db_auth(&draft, "").await.unwrap();
    super::forget(&id);
    assert!(auth
        .password
        .starts_with("reader.cluster-abc.us-east-1.rds.amazonaws.com:15432/"));
}

#[tokio::test]
async fn ssm_region_prefers_the_route_host_then_uses_the_endpoint_hostname() {
    let mut draft = example();
    draft.host = "writer.cluster-abc.us-east-1.rds.amazonaws.com".into();
    draft.endpoint_hostname = Some("writer.cluster-xyz.eu-west-2.rds.amazonaws.com".into());
    assert_eq!(
        super::ssm_region(&draft, "", "").await.unwrap(),
        "us-east-1"
    );
    draft.host = "database.internal".into();
    assert_eq!(
        super::ssm_region(&draft, "", "").await.unwrap(),
        "eu-west-2"
    );
}

#[tokio::test]
async fn redshift_iam_uses_the_correct_api_for_each_database_login() {
    const XML: &str = "<Response><DbUser>iam:analyst</DbUser><DbPassword>dbsecret</DbPassword><Expiration>2033-05-18T03:33:20Z</Expiration></Response>";
    const JSON: &str =
        r#"{"dbUser":"IAMR:analyst","dbPassword":"dbsecret","expiration":2000000000.5}"#;
    let (endpoint, requests) =
        fixture(vec![("200 OK", XML), ("200 OK", XML), ("200 OK", JSON)]).await;
    let mut draft = example();
    draft.engine = Engine::Redshift;
    draft.host = "warehouse.abc.us-east-1.redshift.amazonaws.com".into();
    draft.username = "analyst".into();
    draft.aws = Some(AwsSettings {
        service: AwsService::RedshiftProvisioned,
        auth: AwsAuthMode::Iam,
        region: "us-east-1".into(),
        auto_create_user: true,
        db_groups: "readers, auditors".into(),
        ..Default::default()
    });
    let creds = Credentials::new(
        "EXAMPLE".into(),
        "credential-secret".into(),
        Some("example-token".into()),
        None,
    )
    .unwrap();
    let client = api::client().unwrap();
    api::TEST_ENDPOINT
        .scope(endpoint, async {
            let auth = api::redshift(&client, &draft, "us-east-1", &creds)
                .await
                .unwrap();
            assert_eq!(auth.user, "iam:analyst");
            assert_eq!(auth.password.as_str(), "dbsecret");
            draft.username.clear();
            api::redshift(&client, &draft, "us-east-1", &creds)
                .await
                .unwrap();
            draft.host =
                "warehouse.123456789012.us-east-1.redshift-serverless.amazonaws.com".into();
            draft.aws.as_mut().unwrap().service = AwsService::RedshiftServerless;
            let auth = api::redshift(&client, &draft, "us-east-1", &creds)
                .await
                .unwrap();
            assert_eq!(auth.user, "IAMR:analyst");
        })
        .await;
    let requests = requests.await.unwrap();
    for request in &requests {
        let headers = request.to_ascii_lowercase();
        assert!(headers.contains("authorization: aws4-hmac-sha256 credential=example/"));
        assert!(headers.contains("x-amz-security-token: example-token"));
        assert!(!request.contains("credential-secret"));
    }
    assert!(requests[0].contains("Action=GetClusterCredentials&"));
    assert!(requests[0].contains("AutoCreate=true&"));
    assert!(requests[0].contains("DbGroups.DbGroup.2=auditors"));
    assert!(requests[1].contains("Action=GetClusterCredentialsWithIAM&"));
    assert!(!requests[1].contains("DbUser="));
    assert!(requests[2].contains("RedshiftServerless.GetCredentials"));
    assert!(requests[2].contains(r#""workgroupName":"warehouse""#));
}

#[tokio::test]
async fn ssm_termination_uses_the_identity_that_started_the_session() {
    let (endpoint, requests) = fixture(vec![
        ("200 OK", r#"{"SessionId":"example-id","TokenValue":"example-token","StreamUrl":"wss://example.invalid"}"#),
        ("200 OK", r#"{"SessionId":"example-id"}"#),
    ]).await;
    let auth = super::SsmAuth {
        client: api::client().unwrap(),
        credentials: Credentials::new("SSMKEY".into(), "example".into(), None, None).unwrap(),
        profile: "profile-no-longer-available".into(),
        region: "us-east-1".into(),
    };
    api::TEST_ENDPOINT.scope(endpoint, async {
        auth.start(r#"{"Target":"i-12345","DocumentName":"AWS-StartPortForwardingSessionToRemoteHost"}"#).await.unwrap();
        auth.terminate("example-id").await.unwrap();
    }).await;
    let requests = requests.await.unwrap();
    assert!(requests[0].contains("AmazonSSM.StartSession"));
    assert!(requests[1].contains("AmazonSSM.TerminateSession"));
    assert!(requests[1].contains(r#"{"SessionId":"example-id"}"#));
    assert!(requests
        .iter()
        .all(|request| request.contains("Credential=SSMKEY/")));
}

#[tokio::test]
async fn aurora_discovery_paginates_and_labels_reader_and_writer_endpoints() {
    let (endpoint, requests) = fixture(vec![
        ("200 OK", r#"<DescribeDBClustersResponse><DescribeDBClustersResult><Marker>next+/</Marker><DBClusters><DBCluster><DBClusterIdentifier>orders</DBClusterIdentifier><Engine>aurora-postgresql</Engine><Endpoint>writer.example</Endpoint><ReaderEndpoint>reader.example</ReaderEndpoint><Port>5432</Port></DBCluster><DBCluster><DBClusterIdentifier>mysql</DBClusterIdentifier><Engine>aurora-mysql</Engine><Endpoint>mysql.example</Endpoint><Port>3306</Port></DBCluster></DBClusters></DescribeDBClustersResult></DescribeDBClustersResponse>"#),
        ("200 OK", r#"<DescribeDBClustersResponse><DescribeDBClustersResult><DBClusters><DBCluster><DBClusterIdentifier>billing</DBClusterIdentifier><Engine>aurora-postgresql</Engine><Endpoint>billing.example</Endpoint><Port>6432</Port></DBCluster></DBClusters></DescribeDBClustersResult></DescribeDBClustersResponse>"#),
    ]).await;
    let client = api::client().unwrap();
    let creds = Credentials::new("TESTKEY".into(), "test-secret".into(), None, None).unwrap();
    let resources = api::TEST_ENDPOINT
        .scope(
            endpoint,
            super::discovery::databases(&client, &creds, "us-east-1", AwsService::AuroraPostgres),
        )
        .await
        .unwrap();
    let endpoints: Vec<_> = resources
        .resources
        .iter()
        .map(|r| (r.host.as_str(), r.port, r.role.as_str()))
        .collect();
    assert_eq!(
        endpoints,
        [
            ("writer.example", 5432, "Writer"),
            ("reader.example", 5432, "Reader"),
            ("billing.example", 6432, "Writer")
        ]
    );
    let requests = requests.await.unwrap();
    assert!(requests[0].contains("Action=DescribeDBClusters"));
    assert!(requests[1].contains("Marker=next%2B%2F"));
}

#[tokio::test]
async fn secrets_manager_reads_current_password_each_time_in_the_arn_region() {
    let (endpoint, requests) = fixture(vec![
        (
            "200 OK",
            r#"{"SecretString":"{\"username\":\"db-user\",\"password\":\"first\"}"}"#,
        ),
        (
            "200 OK",
            r#"{"SecretString":"{\"username\":\"db-user\",\"password\":\"rotated\"}"}"#,
        ),
    ])
    .await;
    let client = api::client().unwrap();
    let creds = Credentials::new("TESTKEY".into(), "test-secret".into(), None, None).unwrap();
    let id = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:orders-a1b2c3";
    let region = super::secrets::arn_region(id).unwrap().unwrap();
    api::TEST_ENDPOINT
        .scope(endpoint, async {
            for expected in ["first", "rotated"] {
                let auth = super::secrets::get(&client, &creds, region, id, "")
                    .await
                    .unwrap();
                assert_eq!(auth.user, "db-user");
                assert_eq!(auth.password.as_str(), expected);
            }
        })
        .await;
    for request in requests.await.unwrap() {
        assert!(request.contains("x-amz-target: secretsmanager.GetSecretValue"));
        assert!(request.contains("/eu-west-1/secretsmanager/aws4_request"));
        assert!(request.contains(r#""VersionStage":"AWSCURRENT""#));
    }
}
