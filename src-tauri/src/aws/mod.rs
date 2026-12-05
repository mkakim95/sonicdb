mod api;
pub(crate) mod config;
pub(crate) mod data_api;
pub(crate) mod discovery;
pub(crate) mod model;
mod secrets;
mod sigv4;
pub(crate) mod sso;
#[cfg(test)]
mod tests;

use crate::connections::model::ConnectionDraft;
use model::AwsService;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
};
use zeroize::Zeroizing;

#[derive(Clone)]
struct Credentials {
    key: Zeroizing<String>,
    secret: Zeroizing<String>,
    token: Option<Zeroizing<String>>,
    expires: Option<jiff::Timestamp>,
}

impl Credentials {
    fn new(
        key: String,
        secret: String,
        token: Option<String>,
        expires: Option<jiff::Timestamp>,
    ) -> Result<Self, String> {
        let creds = Self {
            key: Zeroizing::new(key),
            secret: Zeroizing::new(secret),
            token: token.map(Zeroizing::new),
            expires,
        };
        if creds.key.is_empty()
            || creds.secret.is_empty()
            || !creds.key.bytes().all(|b| b.is_ascii_alphanumeric())
            || creds
                .token
                .as_ref()
                .is_some_and(|t| t.is_empty() || t.bytes().any(|b| !b.is_ascii_graphic()))
        {
            return Err("The AWS credentials are incomplete or invalid.".into());
        }
        Ok(creds)
    }
}

#[derive(Clone)]
pub(crate) struct DbAuth {
    pub user: String,
    pub password: Zeroizing<String>,
    expires: Option<jiff::Timestamp>,
}

type Entry<T> = Arc<tokio::sync::Mutex<Option<T>>>;

struct Cache<T>(Mutex<HashMap<(String, String), Entry<T>>>);

impl<T> Default for Cache<T> {
    fn default() -> Self {
        Self(Mutex::new(HashMap::new()))
    }
}

impl<T> Cache<T> {
    fn slot(&self, profile: &str, key: String) -> Result<Entry<T>, String> {
        let key = (profile.to_owned(), key);
        crate::metadata::with_active_request(|| {
            self.0.lock().unwrap().entry(key).or_default().clone()
        })
    }

    fn forget(&self, profile: &str) {
        self.0.lock().unwrap().retain(|(id, _), _| id != profile);
    }
}

#[derive(Default)]
struct State {
    aws: Cache<Credentials>,
    database: Cache<DbAuth>,
}

fn state() -> &'static State {
    static STATE: OnceLock<State> = OnceLock::new();
    STATE.get_or_init(State::default)
}

pub(crate) fn forget(profile: &str) {
    state().aws.forget(profile);
    state().database.forget(profile);
}

pub(crate) fn clear() {
    state().aws.0.lock().unwrap().clear();
    state().database.0.lock().unwrap().clear();
}

fn fresh(expires: Option<jiff::Timestamp>) -> bool {
    expires.is_none_or(|time| time.as_second() > jiff::Timestamp::now().as_second() + 120)
}

async fn credentials(
    profile_id: Option<&str>,
    profile: &str,
    region: &str,
    client: &reqwest::Client,
) -> Result<Credentials, String> {
    // Read environment credentials every time so an inherited session token
    // is never kept after the caller rotates it.
    if profile.is_empty() {
        if let Some(credentials) = config::environment_credentials()? {
            return Ok(credentials);
        }
    }
    let profile = config::selected_profile(profile);
    let slot = profile_id
        .map(|id| state().aws.slot(id, format!("{region}|{profile}")))
        .transpose()?;
    let mut cached = match &slot {
        Some(slot) => Some(slot.lock().await),
        None => None,
    };
    if let Some(existing) = cached
        .as_deref()
        .and_then(Option::as_ref)
        .filter(|c| fresh(c.expires))
    {
        return Ok(existing.clone());
    }
    let profiles = tokio::task::spawn_blocking(config::Profiles::load)
        .await
        .map_err(|_| "Could not read AWS profiles.")??;
    let result = profiles.resolve(&profile, region, client).await?;
    // Re-read static credentials on subsequent connections.
    if let Some(ref mut cached) = cached {
        **cached = result.expires.map(|_| result.clone());
    }
    Ok(result)
}

async fn db_auth(draft: &ConnectionDraft, password: &str) -> Result<DbAuth, String> {
    if let Some(aws) = draft.aws.as_ref().filter(|_| draft.uses_secrets_manager()) {
        let id = aws
            .secret_id
            .as_deref()
            .ok_or("Enter the AWS secret ARN or name.")?;
        let region = match secrets::arn_region(id)? {
            Some(region) => region.to_owned(),
            None => configured_region(&aws.profile, &aws.region, draft.endpoint_hostname())
                .await?
                .ok_or("Enter the AWS region for the secret name.")?,
        };
        let client = api::client()?;
        let creds = credentials(draft.id.as_deref(), &aws.profile, &region, &client).await?;
        return secrets::get(&client, &creds, &region, id, &draft.username).await;
    }
    let Some(aws) = draft.aws.as_ref().filter(|_| draft.uses_iam_auth()) else {
        return Ok(DbAuth {
            user: draft.username.clone(),
            password: Zeroizing::new(password.to_owned()),
            expires: None,
        });
    };
    let host = draft.endpoint_hostname().to_ascii_lowercase();
    let region = if aws.region.is_empty() {
        model::endpoint(&host)
            .map(|(_, region, _)| region)
            .ok_or("Enter the AWS region for IAM authentication.")?
    } else {
        &aws.region
    };
    let slot = draft
        .id
        .as_deref()
        .map(|id| state().database.slot(id, draft.target_key()))
        .transpose()?;
    let mut cached = match &slot {
        Some(slot) => Some(slot.lock().await),
        None => None,
    };
    if let Some(existing) = cached
        .as_deref()
        .and_then(Option::as_ref)
        .filter(|auth| fresh(auth.expires))
    {
        return Ok(existing.clone());
    }
    let client = api::client()?;
    let creds = credentials(draft.id.as_deref(), &aws.profile, region, &client).await?;
    let auth = match aws.service {
        AwsService::RdsPostgres | AwsService::AuroraPostgres => {
            let now = jiff::Timestamp::now();
            let deadline = jiff::Timestamp::from_second(now.as_second() + 900)
                .map_err(|_| "Invalid IAM token expiration.")?;
            DbAuth {
                user: draft.username.clone(),
                password: sigv4::rds_token(
                    &host,
                    draft.iam_endpoint_port.unwrap_or(draft.port),
                    &draft.username,
                    region,
                    &creds,
                    now,
                ),
                expires: Some(creds.expires.map_or(deadline, |time| time.min(deadline))),
            }
        }
        _ => api::redshift(&client, draft, region, &creds).await?,
    };
    if let Some(ref mut cached) = cached {
        **cached = Some(auth.clone());
    }
    Ok(auth)
}

pub(crate) fn validate_secret_reference(id: &str) -> Result<(), String> {
    secrets::arn_region(id).map(|_| ())
}

async fn configured_region(
    profile: &str,
    region: &str,
    endpoint: &str,
) -> Result<Option<String>, String> {
    if !region.is_empty() {
        return Ok(Some(region.to_owned()));
    }
    if let Some((_, region, _)) = model::endpoint(&endpoint.to_ascii_lowercase()) {
        return Ok(Some(region.to_owned()));
    }
    if let Some(region) = std::env::var("AWS_REGION")
        .or_else(|_| std::env::var("AWS_DEFAULT_REGION"))
        .ok()
        .filter(|region| !region.is_empty())
    {
        return Ok(Some(region));
    }
    let profile = config::selected_profile(profile);
    tokio::task::spawn_blocking(move || Ok(config::Profiles::load()?.region(&profile)))
        .await
        .map_err(|_| "Could not read AWS profiles.")?
}

pub(crate) enum ConnectError {
    Transport(String),
    Database(tokio_postgres::Error),
}

impl From<tokio_postgres::Error> for ConnectError {
    fn from(error: tokio_postgres::Error) -> Self {
        Self::Database(error)
    }
}
impl From<String> for ConnectError {
    fn from(error: String) -> Self {
        Self::Transport(error)
    }
}

pub(crate) async fn authenticate<T, F, Fut>(
    draft: &ConnectionDraft,
    password: &str,
    mut connect: F,
) -> Result<T, String>
where
    F: FnMut(DbAuth) -> Fut,
    Fut: std::future::Future<Output = Result<T, ConnectError>>,
{
    let auth = db_auth(draft, password).await?;
    match connect(auth).await {
        Err(ConnectError::Database(error))
            if draft.uses_iam_auth()
                && matches!(
                    error.code().map(|code| code.code()),
                    Some("28P01" | "28000")
                ) =>
        {
            if let Some(id) = &draft.id {
                crate::metadata::with_active_request(|| forget(id))?;
            }
            connect(db_auth(draft, password).await?)
                .await
                .map_err(|error| wire_error(draft, error))
        }
        result => result.map_err(|error| wire_error(draft, error)),
    }
}

fn wire_error(draft: &ConnectionDraft, error: ConnectError) -> String {
    let error = match error {
        ConnectError::Database(error) => error,
        ConnectError::Transport(error) => return error,
    };
    match error.code().map(|code| code.code()) {
        Some("28P01" | "28000") if draft.uses_iam_auth() =>
            "AWS IAM authentication failed. Check database IAM access, the AWS profile and its permissions.",
        Some("28P01" | "28000") if draft.uses_secrets_manager() =>
            "Database authentication failed. Check the database username and the current version of the AWS secret.",
        Some("28P01" | "28000") => "Authentication failed. Check the username, password and server access rules.",
        Some("3D000") => "Database does not exist or is not accessible.",
        Some("53300") => "The database rejected the connection because it has too many connections (SQLSTATE 53300).",
        Some("57P03") => "The database is not ready to accept connections (SQLSTATE 57P03).",
        Some(code) => {
            let engine = draft.engine.display_name();
            return format!("{engine} rejected the connection (SQLSTATE {code}).");
        }
        None => "Could not connect to the database. Check the host, network route and TLS certificate settings.",
    }.into()
}

pub(crate) async fn ssm_region(
    draft: &ConnectionDraft,
    profile: &str,
    override_region: &str,
) -> Result<String, String> {
    let explicit = if !override_region.is_empty() {
        override_region
    } else {
        draft.aws.as_ref().map_or("", |aws| aws.region.as_str())
    };
    let host = if model::endpoint(&draft.host.to_ascii_lowercase()).is_some() {
        &draft.host
    } else {
        draft.endpoint_hostname()
    };
    let region = configured_region(profile, explicit, host)
        .await?
        .ok_or("Enter the AWS region for the SSM managed node.")?;
    if !model::valid_region(&region) {
        return Err("Enter a valid SSM AWS region.".into());
    }
    Ok(region)
}

pub(crate) fn ssm_endpoint(region: &str) -> Result<String, String> {
    Ok(format!("https://{}", api::host("ssm", region)?))
}

pub(crate) struct SsmAuth {
    client: reqwest::Client,
    credentials: Credentials,
    profile: String,
    region: String,
}

impl SsmAuth {
    pub(crate) async fn resolve(
        id: Option<&str>,
        profile: &str,
        region: &str,
    ) -> Result<Self, String> {
        let client = api::client()?;
        let credentials = credentials(id, profile, region, &client).await?;
        Ok(Self {
            client,
            credentials,
            profile: profile.to_owned(),
            region: region.to_owned(),
        })
    }

    pub(crate) async fn start(&self, request: &str) -> Result<Zeroizing<String>, String> {
        api::signed(
            &self.client,
            "ssm",
            &self.region,
            Some("AmazonSSM.StartSession"),
            request,
            &self.credentials,
        )
        .await
    }

    pub(crate) async fn terminate(&self, id: &str) -> Result<(), String> {
        let request = serde_json::json!({ "SessionId": id }).to_string();
        let renewed;
        let signer = if self
            .credentials
            .expires
            .is_some_and(|time| time <= jiff::Timestamp::now())
        {
            renewed = credentials(None, &self.profile, &self.region, &self.client).await?;
            &renewed
        } else {
            &self.credentials
        };
        api::signed(
            &self.client,
            "ssm",
            &self.region,
            Some("AmazonSSM.TerminateSession"),
            &request,
            signer,
        )
        .await
        .map(|_| ())
    }
}
