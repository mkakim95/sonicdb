//! IAM-authenticated requests to Amazon Redshift Data API.
use super::{api, credentials, fresh, model, Credentials};
use crate::connections::model::{ConnectionDraft, Engine};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::time::Duration;

const SERVICE: &str = "redshift-data";
const RESULT_PAGE_LIMIT: usize = 16 * 1024 * 1024;

pub(crate) struct Target<'a> {
    region: String,
    identifier: String,
    serverless: bool,
    draft: &'a ConnectionDraft,
}

impl<'a> Target<'a> {
    pub(crate) fn from_draft(draft: &'a ConnectionDraft) -> Result<Self, String> {
        let aws = draft
            .aws
            .as_ref()
            .filter(|_| draft.engine == Engine::Redshift && draft.uses_iam_auth())
            .ok_or("The Redshift Data API route requires a Redshift profile with AWS IAM authentication.")?;
        let serverless = match aws.service {
            model::AwsService::RedshiftProvisioned => false,
            model::AwsService::RedshiftServerless => true,
            _ => {
                return Err("Choose a Redshift cluster or workgroup for the Data API route.".into())
            }
        };
        let host = draft.endpoint_hostname().to_ascii_lowercase();
        let inferred = model::endpoint(&host).filter(|(service, _, _)| *service == aws.service);
        let identifier = if serverless {
            &aws.workgroup_name
        } else {
            &aws.cluster_identifier
        };
        let identifier = if identifier.is_empty() {
            inferred.map_or("", |(_, _, id)| id)
        } else {
            identifier
        };
        if identifier.is_empty() {
            return Err(if serverless {
                "Enter the Redshift Serverless workgroup name."
            } else {
                "Enter the Redshift cluster identifier."
            }
            .into());
        }
        let region = if aws.region.is_empty() {
            inferred.map_or("", |(_, region, _)| region)
        } else {
            &aws.region
        };
        if !model::valid_region(region) {
            return Err("Enter a valid AWS region for Redshift Data API.".into());
        }
        Ok(Self {
            region: region.into(),
            identifier: identifier.into(),
            serverless,
            draft,
        })
    }

    fn parameters(&self) -> Value {
        let mut value = json!({ "Database": self.draft.database });
        let resource_key = if self.serverless {
            "WorkgroupName"
        } else {
            "ClusterIdentifier"
        };
        value[resource_key] = json!(self.identifier);
        if !self.serverless && !self.draft.username.is_empty() {
            value["DbUser"] = json!(self.draft.username);
        }
        value
    }
}

pub(crate) struct Client<'a> {
    target: Target<'a>,
    http: reqwest::Client,
    credentials: Option<Credentials>,
}

impl<'a> Client<'a> {
    pub(crate) fn new(draft: &'a ConnectionDraft) -> Result<Self, String> {
        Ok(Self {
            target: Target::from_draft(draft)?,
            http: api::client()?,
            credentials: None,
        })
    }

    pub(crate) async fn authorize(&mut self) -> Result<(), String> {
        let Self {
            target,
            http,
            credentials: cached,
        } = self;
        if cached.as_ref().is_none_or(|creds| !fresh(creds.expires)) {
            let profile = &target
                .draft
                .aws
                .as_ref()
                .expect("validated Redshift AWS settings")
                .profile;
            *cached =
                Some(credentials(target.draft.id.as_deref(), profile, &target.region, http).await?);
        }
        Ok(())
    }

    async fn call<T: DeserializeOwned>(
        &mut self,
        action: &str,
        body: Value,
        limit: usize,
    ) -> Result<T, String> {
        let mut retries = 0;
        loop {
            self.authorize().await?;
            match self.send(action, &body, limit).await {
                Err(error) if retries < 2 && transient(&error) => {
                    retries += 1;
                    tokio::time::sleep(Duration::from_millis(retries * 500)).await;
                }
                result => return result,
            }
        }
    }

    async fn send<T: DeserializeOwned>(
        &self,
        action: &str,
        body: &Value,
        limit: usize,
    ) -> Result<T, String> {
        let body = body.to_string();
        let mut request = api::signed_request(
            &self.http,
            SERVICE,
            &self.target.region,
            Some(&format!("RedshiftData.{action}")),
            &body,
            self.credentials.as_ref().expect("resolved AWS credentials"),
        )?;
        if action == "ExecuteStatement" {
            // AWS acknowledges submission asynchronously. Leave time to receive
            // the ID and send cancellation before Disconnect's cleanup deadline.
            request = request.timeout(Duration::from_secs(8));
        }
        let response = api::receive_with_limit(request, limit).await?;
        serde_json::from_str(&response)
            .map_err(|_| format!("Invalid Redshift Data API {action} response."))
    }

    pub(crate) async fn execute(&self, sql: &str, token: &str) -> Result<String, String> {
        let mut body = self.target.parameters();
        body["Sql"] = json!(sql);
        body["ClientToken"] = json!(token);
        let response: Submitted = self.send("ExecuteStatement", &body, 256 * 1024).await?;
        crate::connections::model::validate_id(&response.id)
            .map_err(|_| "Redshift Data API returned an invalid statement identifier.")?;
        Ok(response.id)
    }

    pub(crate) async fn describe(&mut self, id: &str) -> Result<Statement, String> {
        self.call("DescribeStatement", json!({ "Id": id }), 512 * 1024)
            .await
    }

    pub(crate) async fn result(&mut self, id: &str, token: Option<&str>) -> Result<Page, String> {
        let mut body = json!({ "Id": id });
        if let Some(token) = token {
            body["NextToken"] = json!(token);
        }
        self.call("GetStatementResult", body, RESULT_PAGE_LIMIT)
            .await
    }

    pub(crate) async fn cancel(&mut self, id: &str) -> Result<bool, String> {
        let response: Cancellation = self
            .call("CancelStatement", json!({ "Id": id }), 256 * 1024)
            .await?;
        Ok(response.status)
    }

    pub(crate) async fn databases(&mut self) -> Result<Vec<String>, String> {
        use crate::connections::model::MAX_SELECTED_DATABASES;
        let mut names = std::collections::BTreeSet::new();
        let mut seen = std::collections::HashSet::new();
        let mut body = self.target.parameters();
        body["MaxResults"] = json!(100);
        loop {
            let page: DatabasePage = self.call("ListDatabases", body.clone(), 256 * 1024).await?;
            names.extend(page.databases);
            if names.len() > MAX_SELECTED_DATABASES {
                return Err(
                    "The Redshift Data API database list exceeds the explorer limit.".into(),
                );
            }
            let Some(token) = page.next_token.filter(|token| !token.is_empty()) else {
                return Ok(names.into_iter().collect());
            };
            if seen.len() >= 100 || !seen.insert(token.clone()) {
                return Err("Redshift Data API database listing could not be completed.".into());
            }
            body["NextToken"] = json!(token);
        }
    }
}

pub(crate) fn transient(error: &str) -> bool {
    error.ends_with("AWS API over HTTPS.")
        || error == "Could not read the AWS API response."
        || error.starts_with("AWS API request failed (HTTP 5")
        || error.starts_with("AWS API request failed (HTTP 429")
        || error.contains(", ThrottlingException)")
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct DatabasePage {
    #[serde(default)]
    databases: Vec<String>,
    next_token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Submitted {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Cancellation {
    status: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(crate) struct Statement {
    pub status: Status,
    #[serde(default)]
    pub has_result_set: bool,
    pub result_rows: Option<i64>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub(crate) enum Status {
    Submitted,
    Picked,
    Started,
    Finished,
    Aborted,
    Failed,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(crate) struct Page {
    #[serde(default)]
    pub column_metadata: Vec<Column>,
    #[serde(default)]
    pub records: Vec<Vec<Field>>,
    pub next_token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Column {
    pub name: Option<String>,
    pub label: Option<String>,
    pub type_name: Option<String>,
    pub nullable: Option<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Field {
    IsNull(bool),
    BooleanValue(bool),
    LongValue(i64),
    DoubleValue(DoubleValue),
    StringValue(String),
    BlobValue(String),
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum DoubleValue {
    Finite(f64),
    NonFinite(NonFinite),
}

impl std::fmt::Display for DoubleValue {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Finite(value) => write!(out, "{value}"),
            Self::NonFinite(NonFinite::NaN) => out.write_str("NaN"),
            Self::NonFinite(NonFinite::Infinity) => out.write_str("Infinity"),
            Self::NonFinite(NonFinite::NegativeInfinity) => out.write_str("-Infinity"),
        }
    }
}

#[derive(Deserialize)]
pub(crate) enum NonFinite {
    NaN,
    Infinity,
    #[serde(rename = "-Infinity")]
    NegativeInfinity,
}

#[cfg(test)]
#[path = "data_api_tests.rs"]
pub(crate) mod tests;
