use super::{api, configured_region, credentials, model::AwsService, sigv4, Credentials};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct AwsDatabaseResource {
    pub(super) identifier: String,
    pub(super) host: String,
    pub(super) port: u16,
    pub(super) role: String,
    region: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct AwsManagedNode {
    id: String,
    name: Option<String>,
    region: String,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct AwsDatabaseDiscovery {
    pub(super) resources: Vec<AwsDatabaseResource>,
    warning: Option<String>,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct AwsSsmDiscovery {
    resources: Vec<AwsManagedNode>,
    warning: Option<String>,
}

#[tauri::command]
pub async fn discover_aws_databases(
    profile: String,
    region: String,
    service: AwsService,
) -> Result<AwsDatabaseDiscovery, String> {
    finish_discovery(async {
        let region = discovery_region(&profile, &region).await?;
        let client = api::client()?;
        let creds = credentials(None, &profile, &region, &client).await?;
        let mut result = databases(&client, &creds, &region, service).await?;
        result
            .resources
            .sort_by(|a, b| a.identifier.cmp(&b.identifier));
        Ok(result)
    })
    .await
}

#[tauri::command]
pub async fn discover_ssm_nodes(
    profile: String,
    region: String,
) -> Result<AwsSsmDiscovery, String> {
    finish_discovery(async {
        let region = discovery_region(&profile, &region).await?;
        let client = api::client()?;
        let creds = credentials(None, &profile, &region, &client).await?;
        managed_nodes(&client, &creds, &region).await
    })
    .await
}

async fn finish_discovery<T>(
    operation: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::time::timeout(std::time::Duration::from_secs(60), operation)
        .await
        .map_err(|_| "AWS resource discovery timed out. Try again.")?
}

async fn discovery_region(profile: &str, region: &str) -> Result<String, String> {
    configured_region(profile, region, "")
        .await?
        .ok_or("Enter an AWS region to discover resources.".into())
}

struct Discovery<'a> {
    client: &'a reqwest::Client,
    creds: &'a Credentials,
    region: &'a str,
}

impl Discovery<'_> {
    async fn query<T: DeserializeOwned>(
        &self,
        service: &str,
        version: &str,
        action: &str,
        params: &[(&str, &str)],
    ) -> Result<T, String> {
        let mut all = Vec::with_capacity(params.len() + 2);
        all.extend([("Action", action), ("Version", version)]);
        all.extend_from_slice(params);
        let response = api::signed(
            self.client,
            service,
            self.region,
            None,
            &sigv4::query(&all),
            self.creds,
        )
        .await?;
        quick_xml::de::from_str(&response).map_err(|_| format!("Invalid AWS {action} response."))
    }

    async fn json<T: DeserializeOwned>(
        &self,
        service: &str,
        target: &str,
        body: &Value,
    ) -> Result<T, String> {
        let response = api::signed(
            self.client,
            service,
            self.region,
            Some(target),
            &body.to_string(),
            self.creds,
        )
        .await?;
        serde_json::from_str(&response).map_err(|_| format!("Invalid AWS {target} response."))
    }
}

#[derive(Default)]
struct Pages {
    seen: HashSet<String>,
    token: Option<String>,
}

impl Pages {
    fn advance(&mut self, token: Option<String>) -> Result<bool, String> {
        self.token = token.filter(|token| !token.is_empty());
        let Some(token) = &self.token else {
            return Ok(false);
        };
        if self.seen.len() >= 100 || !self.seen.insert(token.clone()) {
            return Err("AWS discovery returned too many pages or a repeated page token.".into());
        }
        Ok(true)
    }

    fn query(&self, name: &'static str) -> Option<(&'static str, &str)> {
        self.token.as_deref().map(|token| (name, token))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Endpoint {
    #[serde(default)]
    address: String,
    #[serde(default)]
    port: u16,
}

#[derive(Deserialize)]
struct Items<T> {
    #[serde(rename = "$value", default = "Vec::new")]
    values: Vec<T>,
}

#[derive(Deserialize)]
struct RdsInstanceResponse {
    #[serde(rename = "DescribeDBInstancesResult")]
    result: RdsInstancePage,
}
#[derive(Deserialize)]
struct RdsInstancePage {
    #[serde(rename = "DBInstances")]
    instances: Items<RdsInstance>,
    #[serde(rename = "Marker")]
    marker: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RdsInstance {
    #[serde(rename = "DBInstanceIdentifier")]
    id: String,
    engine: String,
    endpoint: Option<Endpoint>,
    #[serde(rename = "DBClusterIdentifier")]
    cluster: Option<String>,
    #[serde(rename = "ReadReplicaSourceDBInstanceIdentifier")]
    replica_source: Option<String>,
}

#[derive(Deserialize)]
struct RdsClusterResponse {
    #[serde(rename = "DescribeDBClustersResult")]
    result: RdsClusterPage,
}
#[derive(Deserialize)]
struct RdsClusterPage {
    #[serde(rename = "DBClusters")]
    clusters: Items<RdsCluster>,
    #[serde(rename = "Marker")]
    marker: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RdsCluster {
    #[serde(rename = "DBClusterIdentifier")]
    id: String,
    engine: String,
    endpoint: Option<String>,
    reader_endpoint: Option<String>,
    port: Option<u16>,
}

#[derive(Deserialize)]
struct RedshiftResponse {
    #[serde(rename = "DescribeClustersResult")]
    result: RedshiftPage,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RedshiftPage {
    clusters: Items<RedshiftCluster>,
    marker: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RedshiftCluster {
    cluster_identifier: String,
    endpoint: Option<Endpoint>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkgroupPage {
    workgroups: Vec<Workgroup>,
    next_token: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Workgroup {
    workgroup_name: String,
    endpoint: Option<WorkgroupEndpoint>,
}
#[derive(Deserialize)]
struct WorkgroupEndpoint {
    #[serde(default)]
    address: String,
    #[serde(default)]
    port: u16,
}

pub(super) async fn databases(
    client: &reqwest::Client,
    creds: &Credentials,
    region: &str,
    service: AwsService,
) -> Result<AwsDatabaseDiscovery, String> {
    let aws = Discovery {
        client,
        creds,
        region,
    };
    let mut resources = Vec::new();
    let mut add = |identifier: String, host: String, port, role: &str| {
        if !host.is_empty() && port != 0 {
            resources.push(AwsDatabaseResource {
                identifier,
                host,
                port,
                role: role.into(),
                region: region.into(),
            });
        }
    };
    let mut warning = None;
    if service == AwsService::RdsPostgres {
        let mut pages = Pages::default();
        loop {
            let mut params = vec![
                ("MaxRecords", "20"),
                ("Filters.Filter.1.Name", "engine"),
                ("Filters.Filter.1.Values.Value.1", "postgres"),
            ];
            params.extend(pages.query("Marker"));
            let page = match aws
                .query::<RdsInstanceResponse>("rds", "2014-10-31", "DescribeDBInstances", &params)
                .await
            {
                Ok(response) => response.result,
                Err(error) if access_denied(&error) => {
                    warning =
                        Some("RDS instances require rds:DescribeDBInstances permission.".into());
                    break;
                }
                Err(error) => return Err(error),
            };
            for instance in page.instances.values {
                if instance.engine == "postgres" && instance.cluster.is_none() {
                    if let Some(endpoint) = instance.endpoint {
                        let role = if instance.replica_source.is_some() {
                            "Reader"
                        } else {
                            "Writer"
                        };
                        add(instance.id, endpoint.address, endpoint.port, role);
                    }
                }
            }
            if !pages.advance(page.marker)? {
                break;
            }
        }
    }
    let mut pages = Pages::default();
    loop {
        let token = match service {
            AwsService::RdsPostgres | AwsService::AuroraPostgres => {
                let engine = if service == AwsService::AuroraPostgres {
                    "aurora-postgresql"
                } else {
                    "postgres"
                };
                let mut params = vec![
                    ("MaxRecords", "20"),
                    ("Filters.Filter.1.Name", "engine"),
                    ("Filters.Filter.1.Values.Value.1", engine),
                ];
                params.extend(pages.query("Marker"));
                let page = match aws
                    .query::<RdsClusterResponse>("rds", "2014-10-31", "DescribeDBClusters", &params)
                    .await
                {
                    Ok(response) => response.result,
                    Err(error)
                        if service == AwsService::RdsPostgres
                            && warning.is_none()
                            && access_denied(&error) =>
                    {
                        warning =
                            Some("RDS clusters require rds:DescribeDBClusters permission.".into());
                        break;
                    }
                    Err(error) => return Err(error),
                };
                for cluster in page.clusters.values {
                    if cluster.engine != engine {
                        continue;
                    }
                    if let Some(port) = cluster.port {
                        if let Some(host) = cluster.endpoint {
                            add(cluster.id.clone(), host, port, "Writer");
                        }
                        if let Some(host) = cluster.reader_endpoint {
                            add(cluster.id, host, port, "Reader");
                        }
                    }
                }
                page.marker
            }
            AwsService::RedshiftProvisioned => {
                let mut params = vec![("MaxRecords", "20")];
                params.extend(pages.query("Marker"));
                let page = aws
                    .query::<RedshiftResponse>(
                        "redshift",
                        "2012-12-01",
                        "DescribeClusters",
                        &params,
                    )
                    .await?
                    .result;
                for cluster in page.clusters.values {
                    if let Some(endpoint) = cluster.endpoint {
                        add(
                            cluster.cluster_identifier,
                            endpoint.address,
                            endpoint.port,
                            "",
                        );
                    }
                }
                page.marker
            }
            AwsService::RedshiftServerless => {
                let mut body = json!({"maxResults": 20});
                if let Some(token) = &pages.token {
                    body["nextToken"] = json!(token);
                }
                let page: WorkgroupPage = aws
                    .json(
                        "redshift-serverless",
                        "RedshiftServerless.ListWorkgroups",
                        &body,
                    )
                    .await?;
                for group in page.workgroups {
                    if let Some(endpoint) = group.endpoint {
                        add(group.workgroup_name, endpoint.address, endpoint.port, "");
                    }
                }
                page.next_token
            }
        };
        if !pages.advance(token)? {
            break;
        }
    }
    Ok(AwsDatabaseDiscovery { resources, warning })
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SsmPage {
    instance_information_list: Vec<SsmInstance>,
    next_token: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SsmInstance {
    instance_id: String,
    computer_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TagsPage {
    tag_set: Items<Tag>,
    next_token: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tag {
    resource_id: String,
    key: String,
    value: Option<String>,
}

async fn managed_nodes(
    client: &reqwest::Client,
    creds: &Credentials,
    region: &str,
) -> Result<AwsSsmDiscovery, String> {
    let aws = Discovery {
        client,
        creds,
        region,
    };
    let mut pages = Pages::default();
    let mut nodes = Vec::new();
    loop {
        let mut body =
            json!({ "MaxResults": 50, "Filters": [{ "Key": "PingStatus", "Values": ["Online"] }] });
        if let Some(token) = &pages.token {
            body["NextToken"] = json!(token);
        }
        let page: SsmPage = aws
            .json("ssm", "AmazonSSM.DescribeInstanceInformation", &body)
            .await?;
        nodes.extend(
            page.instance_information_list
                .into_iter()
                .filter_map(|node| {
                    let id = node.instance_id;
                    (id.starts_with("i-") || id.starts_with("mi-")).then(|| AwsManagedNode {
                        name: if id.starts_with("mi-") {
                            node.computer_name
                        } else {
                            None
                        },
                        id,
                        region: region.into(),
                    })
                }),
        );
        if !pages.advance(page.next_token)? {
            break;
        }
    }

    let ids: Vec<_> = nodes
        .iter()
        .filter(|node| node.id.starts_with("i-"))
        .map(|node| node.id.as_str())
        .collect();
    let (tags, warning) = ec2_names(&aws, &ids).await?;
    for node in &mut nodes {
        if let Some(name) = tags.get(&node.id) {
            node.name = Some(name.clone());
        }
    }
    nodes.sort_by(|a, b| {
        a.name
            .as_ref()
            .unwrap_or(&a.id)
            .cmp(b.name.as_ref().unwrap_or(&b.id))
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(AwsSsmDiscovery {
        resources: nodes,
        warning,
    })
}

async fn ec2_names(
    aws: &Discovery<'_>,
    ids: &[&str],
) -> Result<(HashMap<String, String>, Option<String>), String> {
    let mut names = HashMap::new();
    for chunk in ids.chunks(50) {
        let filters: Vec<_> = chunk
            .iter()
            .enumerate()
            .map(|(index, id)| (format!("Filter.2.Value.{}", index + 1), *id))
            .collect();
        let mut pages = Pages::default();
        loop {
            let mut params = vec![
                ("MaxResults", "100"),
                ("Filter.1.Name", "key"),
                ("Filter.1.Value.1", "Name"),
                ("Filter.2.Name", "resource-id"),
            ];
            params.extend(filters.iter().map(|(key, value)| (key.as_str(), *value)));
            params.extend(pages.query("NextToken"));
            let page = match aws
                .query::<TagsPage>("ec2", "2016-11-15", "DescribeTags", &params)
                .await
            {
                Ok(page) => page,
                Err(error) if access_denied(&error) => {
                    return Ok((
                        names,
                        Some("EC2 instance names require ec2:DescribeTags permission.".into()),
                    ));
                }
                Err(error) => return Err(error),
            };
            for tag in page.tag_set.values {
                if tag.key == "Name" {
                    if let Some(name) = tag.value.filter(|value| !value.trim().is_empty()) {
                        names.insert(tag.resource_id, name);
                    }
                }
            }
            if !pages.advance(page.next_token)? {
                break;
            }
        }
    }
    Ok((names, None))
}

fn access_denied(error: &str) -> bool {
    [
        ", AccessDenied",
        ", UnauthorizedException",
        ", UnauthorizedOperation",
        ", Client.UnauthorizedOperation",
    ]
    .iter()
    .any(|code| error.contains(code))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn merges_ec2_name_tags_across_paginated_ssm_nodes() {
        let (url, requests) = super::super::tests::fixture(vec![
            ("200 OK", r#"{"InstanceInformationList":[{"InstanceId":"i-123"}],"NextToken":"page2"}"#),
            ("200 OK", r#"{"InstanceInformationList":[{"InstanceId":"mi-456","ComputerName":"lab-node"}]}"#),
            ("200 OK", "<DescribeTagsResponse xmlns=\"http://ec2.amazonaws.com/doc/2016-11-15/\"><tagSet><item><resourceId>i-123</resourceId><key>Name</key><value>Analytics &amp; ETL</value></item></tagSet></DescribeTagsResponse>"),
        ]).await;
        let client = api::client().unwrap();
        let creds = Credentials::new("TESTKEY".into(), "test-secret".into(), None, None).unwrap();
        let nodes = api::TEST_ENDPOINT
            .scope(url, managed_nodes(&client, &creds, "us-east-1"))
            .await
            .unwrap();
        let nodes = nodes.resources;
        assert_eq!(nodes[0].name.as_deref(), Some("Analytics & ETL"));
        assert_eq!(nodes[0].id, "i-123");
        assert_eq!(nodes[1].name.as_deref(), Some("lab-node"));
        let requests = requests.await.unwrap();
        assert!(requests[0].contains("x-amz-target: AmazonSSM.DescribeInstanceInformation"));
        assert!(requests[1].contains(r#""NextToken":"page2""#));
        assert!(requests[2].contains("Filter.2.Value.1=i-123"));
    }

    #[tokio::test]
    async fn rds_discovery_keeps_instances_when_cluster_listing_is_denied() {
        let (url, requests) = super::super::tests::fixture(vec![
            ("200 OK", "<DescribeDBInstancesResponse><DescribeDBInstancesResult><DBInstances><DBInstance><DBInstanceIdentifier>reader</DBInstanceIdentifier><Engine>postgres</Engine><ReadReplicaSourceDBInstanceIdentifier>source</ReadReplicaSourceDBInstanceIdentifier><Endpoint><Address>reader.example</Address><Port>5432</Port></Endpoint></DBInstance></DBInstances></DescribeDBInstancesResult></DescribeDBInstancesResponse>"),
            ("403 Forbidden", "<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>"),
        ]).await;
        let client = api::client().unwrap();
        let creds = Credentials::new("TESTKEY".into(), "test-secret".into(), None, None).unwrap();
        let discovery = api::TEST_ENDPOINT
            .scope(
                url,
                databases(&client, &creds, "us-east-1", AwsService::RdsPostgres),
            )
            .await
            .unwrap();
        assert_eq!(discovery.resources[0].role, "Reader");
        assert!(discovery
            .warning
            .unwrap()
            .contains("rds:DescribeDBClusters"));
        let requests = requests.await.unwrap();
        assert!(requests[0].contains("Action=DescribeDBInstances"));
        assert!(requests[1].contains("Action=DescribeDBClusters"));
    }

    #[tokio::test]
    async fn redshift_discovery_uses_query_for_clusters_and_json_for_workgroups() {
        let (url, requests) = super::super::tests::fixture(vec![
            ("200 OK", "<DescribeClustersResponse><DescribeClustersResult><Clusters><Cluster><ClusterIdentifier>provisioned</ClusterIdentifier><Endpoint><Address>cluster.example</Address><Port>5439</Port></Endpoint></Cluster></Clusters></DescribeClustersResult></DescribeClustersResponse>"),
            ("200 OK", r#"{"workgroups":[{"workgroupName":"serverless","endpoint":{"address":"workgroup.example","port":5555}}]}"#),
        ]).await;
        let client = api::client().unwrap();
        let creds = Credentials::new("TESTKEY".into(), "test-secret".into(), None, None).unwrap();
        api::TEST_ENDPOINT
            .scope(url, async {
                let clusters = databases(
                    &client,
                    &creds,
                    "us-east-1",
                    AwsService::RedshiftProvisioned,
                )
                .await
                .unwrap();
                let clusters = clusters.resources;
                let workgroups =
                    databases(&client, &creds, "us-east-1", AwsService::RedshiftServerless)
                        .await
                        .unwrap();
                assert_eq!(
                    (clusters[0].identifier.as_str(), clusters[0].port),
                    ("provisioned", 5439)
                );
                let workgroups = workgroups.resources;
                assert_eq!(
                    (workgroups[0].identifier.as_str(), workgroups[0].port),
                    ("serverless", 5555)
                );
            })
            .await;
        let requests = requests.await.unwrap();
        assert!(requests[0].contains("Action=DescribeClusters"));
        assert!(requests[1].contains("x-amz-target: RedshiftServerless.ListWorkgroups"));
    }
}
