use super::{
    api,
    config::{self, Profiles, SsoEntry, SSO_CACHE_WRITE},
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{future::Future, time::Duration};
use tokio::time::{sleep, timeout_at, Instant};

const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct AwsSsoStatus {
    profile: String,
    expires_at: Option<String>,
}

#[tauri::command]
pub async fn aws_sso_status(profile: String) -> Result<Option<AwsSsoStatus>, String> {
    tokio::task::spawn_blocking(move || {
        if profile.is_empty() && config::environment_credentials()?.is_some() {
            return Ok(None);
        }
        let profile = config::selected_profile(&profile);
        let profiles = Profiles::load()?;
        let expires_at = profiles
            .sso_entry(&profile)?
            .map(|entry| entry.expiration().map(|expiration| expiration.to_string()));
        Ok(expires_at.map(|expires_at| AwsSsoStatus {
            profile,
            expires_at,
        }))
    })
    .await
    .map_err(|_| "Could not read the AWS SSO session.")?
}

#[tauri::command]
pub async fn sign_in_aws_sso(profile: String) -> Result<AwsSsoStatus, String> {
    static LOGIN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _login = LOGIN
        .try_lock()
        .map_err(|_| "An AWS SSO sign-in is already in progress.")?;
    let profile = config::selected_profile(&profile);
    let profiles = tokio::task::spawn_blocking(Profiles::load)
        .await
        .map_err(|_| "Could not read AWS profiles.")??;
    let entry = profiles
        .sso_entry(&profile)?
        .ok_or("Choose an AWS IAM Identity Center profile to sign in.")?;
    let expires_at = device_login(&entry, open_browser).await?;
    super::clear();
    Ok(AwsSsoStatus {
        profile,
        expires_at: Some(expires_at.to_string()),
    })
}

pub(super) async fn device_login<F, Fut>(
    entry: &SsoEntry<'_>,
    open: F,
) -> Result<jiff::Timestamp, String>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<(), String>>,
{
    let client = api::client()?;
    let host = api::host("oidc", entry.region)?;
    let start_url = resolve_start_url(&client, entry.start_url).await?;
    let scopes: Vec<_> = entry
        .scopes
        .split([',', ' ', '\t'])
        .filter(|s| !s.is_empty())
        .collect();
    let registration = oidc(
        &client,
        &host,
        "/client/register",
        &json!({
            "clientName": "SonicDB", "clientType": "public", "scopes": scopes,
        }),
    )
    .await?;
    let client_id = api::json_field(&registration, "clientId")?;
    let client_secret = api::json_field(&registration, "clientSecret")?;
    let device = oidc(
        &client,
        &host,
        "/device_authorization",
        &json!({
            "clientId": client_id, "clientSecret": client_secret, "startUrl": start_url,
        }),
    )
    .await?;
    let code = api::json_field(&device, "deviceCode")?;
    let lifetime = device["expiresIn"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or("AWS SSO did not return a valid device authorization lifetime.")?;
    let deadline = Instant::now() + Duration::from_secs(lifetime.min(3600));
    let verification = api::json_field(&device, "verificationUriComplete")?;
    let verification =
        https_url(&verification).ok_or("AWS SSO returned an invalid verification URL.")?;
    open(verification.into()).await?;

    let request = json!({
        "clientId": client_id, "clientSecret": client_secret,
        "deviceCode": code, "grantType": DEVICE_GRANT,
    });
    let mut interval = Duration::from_secs(device["interval"].as_u64().unwrap_or(5).clamp(1, 3600));
    let token = timeout_at(deadline, async {
        loop {
            sleep(interval).await;
            let (status, response) = exchange(&client, &host, "/token", &request).await?;
            if status.is_success() {
                return Ok(response);
            }
            match response["error"].as_str() {
                Some("authorization_pending") => {}
                Some("slow_down") => interval += Duration::from_secs(5),
                Some("access_denied") => return Err("AWS SSO sign-in was denied.".into()),
                Some("expired_token") => return Err(expired()),
                _ => return Err(oidc_error(status)),
            }
        }
    })
    .await
    .map_err(|_| expired())??;
    let now = jiff::Timestamp::now();
    let seconds = token["expiresIn"]
        .as_i64()
        .filter(|seconds| *seconds > 0)
        .ok_or("AWS SSO did not return a valid token lifetime.")?;
    let expires_at = jiff::Timestamp::from_second(now.as_second().saturating_add(seconds))
        .map_err(|_| "AWS SSO returned an invalid expiration.")?;
    let mut cache = json!({
        "startUrl": entry.start_url, "region": entry.region,
        "accessToken": api::json_field(&token, "accessToken")?,
        "expiresAt": expires_at.to_string(),
    });
    if let Some(refresh) = token["refreshToken"]
        .as_str()
        .filter(|token| !token.is_empty())
    {
        let registration_expires = registration["clientSecretExpiresAt"]
            .as_i64()
            .and_then(|time| jiff::Timestamp::from_second(time).ok())
            .ok_or("AWS SSO returned an invalid client registration expiration.")?;
        cache["refreshToken"] = json!(refresh);
        cache["clientId"] = json!(client_id);
        cache["clientSecret"] = json!(client_secret);
        cache["registrationExpiresAt"] = json!(registration_expires.to_string());
    }
    let _lock = SSO_CACHE_WRITE.lock().await;
    entry.save(&cache)?;
    Ok(expires_at)
}

fn expired() -> String {
    "AWS SSO sign-in expired. Start sign-in again.".into()
}

fn https_url(value: &str) -> Option<reqwest::Url> {
    reqwest::Url::parse(value).ok().filter(|url| {
        url.scheme() == "https"
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

fn aws_portal(url: &reqwest::Url) -> bool {
    let host = url.host_str().unwrap_or_default().trim_end_matches('.');
    [
        ".awsapps.com",
        ".awsapps.cn",
        ".app.aws",
        ".portal.amazonaws.com",
        ".portal.amazonaws.com.cn",
        ".app.amazonwebservices.com.cn",
        "identitycenter.amazonaws.com",
        "identitycenter.amazonaws.com.cn",
        "identitycenter.us-gov.amazonaws.com",
    ]
    .iter()
    .any(|domain| {
        if domain.starts_with('.') {
            host.ends_with(domain)
        } else {
            host == *domain
        }
    })
}

async fn resolve_start_url(client: &reqwest::Client, start_url: &str) -> Result<String, String> {
    let url = https_url(start_url).ok_or("The AWS SSO start URL must be an HTTPS URL.")?;
    if aws_portal(&url) {
        return Ok(start_url.into());
    }
    // An administrator can configure a vanity URL that redirects to the AWS
    // access portal. Resolve just that redirect without sending credentials.
    let error = "Could not resolve the AWS SSO start URL to an AWS access portal.";
    let mut response = client.head(url.clone()).send().await.map_err(|_| error)?;
    if matches!(response.status().as_u16(), 405 | 501) {
        response = client.get(url.clone()).send().await.map_err(|_| error)?;
    }
    let location = response
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .filter(|_| matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308))
        .ok_or(error)?;
    let resolved = url.join(location).map_err(|_| error)?;
    let mut resolved = https_url(resolved.as_str())
        .filter(aws_portal)
        .ok_or(error)?;
    resolved.set_query(None);
    resolved.set_fragment(None);
    Ok(resolved.into())
}

fn oidc_error(status: reqwest::StatusCode) -> String {
    format!("AWS SSO sign-in failed (HTTP {}). Check the AWS profile and Identity Center configuration.", status.as_u16())
}

async fn exchange(
    client: &reqwest::Client,
    host: &str,
    path: &str,
    request: &Value,
) -> Result<(reqwest::StatusCode, Value), String> {
    let (status, _, body) = api::response(
        client
            .post(api::url(host, path))
            .header("content-type", "application/json")
            .body(request.to_string()),
    )
    .await?;
    let value = serde_json::from_str(&body).map_err(|_| oidc_error(status))?;
    Ok((status, value))
}

async fn oidc(
    client: &reqwest::Client,
    host: &str,
    path: &str,
    request: &Value,
) -> Result<Value, String> {
    let (status, value) = exchange(client, host, path, request).await?;
    if status.is_success() {
        Ok(value)
    } else {
        Err(oidc_error(status))
    }
}

async fn open_browser(url: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut command = tokio::process::Command::new("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let mut command = tokio::process::Command::new("/usr/bin/xdg-open");
    #[cfg(target_os = "windows")]
    let mut command = {
        let system = std::env::var_os("SystemRoot")
            .ok_or("Could not locate the Windows browser launcher.")?;
        let mut command = tokio::process::Command::new(
            std::path::Path::new(&system)
                .join("System32")
                .join("rundll32.exe"),
        );
        command.arg("url.dll,FileProtocolHandler");
        command
    };
    let error = "Could not open the browser for AWS SSO sign-in.";
    let mut child = command
        .arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| error)?;
    match tokio::time::timeout(Duration::from_secs(1), child.wait()).await {
        Ok(Ok(status)) if status.success() => Ok(()),
        Ok(_) => Err(error.into()),
        Err(_) => {
            // Some Linux browser launchers stay alive until the browser exits.
            tokio::spawn(async move {
                let _ = child.wait().await;
            });
            Ok(())
        }
    }
}
