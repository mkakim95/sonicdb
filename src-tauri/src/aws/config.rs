use super::{api, Credentials};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::{
    collections::BTreeMap,
    env,
    ffi::OsStr,
    io::Read,
    path::{Path, PathBuf},
};
use tokio::io::AsyncReadExt;
use zeroize::{Zeroize, Zeroizing};

type Properties = BTreeMap<String, String>;

pub(super) static SSO_CACHE_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) struct SsoEntry<'a> {
    pub(super) region: &'a str,
    pub(super) start_url: &'a str,
    pub(super) scopes: &'a str,
    pub(super) file: PathBuf,
}

impl SsoEntry<'_> {
    pub(super) fn expiration(&self) -> Option<jiff::Timestamp> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct CachedToken<'a> {
            expires_at: &'a str,
            access_token: &'a str,
        }
        let raw = Zeroizing::new(bounded_file(&self.file, 64 * 1024).ok()?);
        let state: CachedToken<'_> = serde_json::from_str(&raw).ok()?;
        (!state.access_token.is_empty())
            .then(|| cache_expiration(state.expires_at))
            .flatten()
    }

    pub(super) fn save(&self, token: &serde_json::Value) -> Result<(), String> {
        let error = |_| "Could not write the AWS SSO login cache.".to_owned();
        let folder = self
            .file
            .parent()
            .ok_or("The AWS SSO cache path is invalid.")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .mode(0o700)
                .recursive(true)
                .create(folder)
                .map_err(error)?;
        }
        #[cfg(not(unix))]
        std::fs::create_dir_all(folder).map_err(error)?;
        // NamedTempFile uses private permissions and replaces the cache atomically.
        let mut temp = tempfile::NamedTempFile::new_in(folder).map_err(error)?;
        serde_json::to_writer(&mut temp, token)
            .map_err(|_| "Could not serialize the AWS SSO login cache.")?;
        temp.persist(&self.file)
            .map_err(|_| "Could not update the AWS SSO login cache.")?;
        Ok(())
    }
}

fn cache_expiration(value: &str) -> Option<jiff::Timestamp> {
    if let Some(time) = value.strip_suffix("UTC") {
        format!("{time}Z").parse().ok()
    } else {
        value.parse().ok()
    }
}

#[derive(Default)]
pub(super) struct Profiles {
    profiles: BTreeMap<String, Properties>,
    sso: BTreeMap<String, Properties>,
    root: Option<PathBuf>,
}

impl Drop for Profiles {
    fn drop(&mut self) {
        for fields in self.profiles.values_mut().chain(self.sso.values_mut()) {
            for value in fields.values_mut() {
                value.zeroize();
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct AwsProfileSummary {
    name: String,
    region: Option<String>,
    is_sso: bool,
    has_role_arn: bool,
    sso_session: Option<String>,
}

pub(super) fn bounded_file(path: &Path, limit: usize) -> std::io::Result<String> {
    if !std::fs::metadata(path)?.is_file() {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let mut value = String::new();
    std::fs::File::open(path)?
        .take(limit as u64 + 1)
        .read_to_string(&mut value)?;
    if value.len() > limit {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(value)
}

fn aws_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(|home| PathBuf::from(home).join(".aws"))
}

fn read_ini(variable: &str, file: &str) -> Result<Zeroizing<String>, String> {
    let path = env::var_os(variable)
        .map(PathBuf::from)
        .or_else(|| aws_dir().map(|dir| dir.join(file)));
    match path.map(|path| bounded_file(&path, 1024 * 1024)) {
        None => Ok(Zeroizing::new(String::new())),
        Some(Ok(input)) => Ok(Zeroizing::new(input)),
        Some(Err(err)) if err.kind() == std::io::ErrorKind::NotFound => {
            Ok(Zeroizing::new(String::new()))
        }
        _ => Err(format!(
            "Could not read the AWS {file} file. Check its format and permissions."
        )),
    }
}

impl Profiles {
    pub(super) fn load() -> Result<Self, String> {
        let mut profiles = Self::default();
        profiles.root = aws_dir();
        profiles.parse(&read_ini("AWS_CONFIG_FILE", "config")?, false);
        profiles.parse(
            &read_ini("AWS_SHARED_CREDENTIALS_FILE", "credentials")?,
            true,
        );
        Ok(profiles)
    }

    fn parse(&mut self, input: &str, credentials: bool) {
        let mut section = None;
        let mut property_indent = None;
        for raw in input.lines() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with(['#', ';']) {
                continue;
            }
            if let Some(name) = line.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
                let name = name.trim();
                property_indent = None;
                section = if credentials || name == "default" {
                    Some(self.profiles.entry(name.to_owned()).or_default())
                } else if let Some(name) = name.strip_prefix("profile ") {
                    Some(self.profiles.entry(name.trim().to_owned()).or_default())
                } else {
                    name.strip_prefix("sso-session ")
                        .map(|name| self.sso.entry(name.trim().to_owned()).or_default())
                };
                continue;
            }
            let indent = raw.len() - raw.trim_start().len();
            if property_indent.is_some_and(|base| indent > base) {
                continue;
            }
            if let (Some(props), Some((key, value))) =
                (section.as_deref_mut(), line.split_once('='))
            {
                property_indent = Some(indent);
                props.insert(key.trim().to_ascii_lowercase(), value.trim().to_owned());
            }
        }
    }

    pub(super) fn region(&self, profile: &str) -> Option<String> {
        self.profiles.get(profile)?.get("region").cloned()
    }

    fn sso_source(&self, profile: &str) -> Option<&Properties> {
        let mut current = profile;
        for _ in 0..=5 {
            let props = self.profiles.get(current)?;
            if props.contains_key("role_arn") {
                if props.contains_key("mfa_serial") {
                    return None;
                }
                let source = props.get("source_profile")?;
                if source == current {
                    return None;
                }
                current = source;
                continue;
            }
            return (!props.contains_key("aws_access_key_id")
                && (props.contains_key("sso_session") || props.contains_key("sso_start_url")))
            .then_some(props);
        }
        None
    }

    pub(super) fn sso_entry(&self, profile: &str) -> Result<Option<SsoEntry<'_>>, String> {
        self.sso_source(profile)
            .map(|props| self.sso_cache_entry(props))
            .transpose()
    }

    fn sso_cache_entry<'a>(&'a self, props: &'a Properties) -> Result<SsoEntry<'a>, String> {
        let session = props.get("sso_session");
        let sso = match session {
            Some(name) => self
                .sso
                .get(name)
                .ok_or("The AWS sso-session section was not found.")?,
            None => props,
        };
        let region = required(sso, "sso_region")?;
        let start_url = required(sso, "sso_start_url")?;
        let key = session.map_or(start_url, String::as_str);
        let file = self
            .root
            .as_ref()
            .ok_or("Could not locate the AWS SSO login cache.")?
            .join("sso/cache")
            .join(format!("{}.json", super::sigv4::hex(&Sha1::digest(key))));
        Ok(SsoEntry {
            region,
            start_url,
            scopes: sso
                .get("sso_registration_scopes")
                .map_or("sso:account:access", String::as_str),
            file,
        })
    }

    pub(super) async fn resolve(
        &self,
        profile: &str,
        region: &str,
        client: &reqwest::Client,
    ) -> Result<Credentials, String> {
        let mut chain = Vec::new();
        let mut current = profile;
        let mut visited = Vec::new();
        let mut credentials = loop {
            if visited.contains(&current) || visited.len() > 5 {
                return Err("AWS source profiles contain a cycle or exceed five role hops.".into());
            }
            visited.push(current);
            let props = self
                .profiles
                .get(current)
                .ok_or("AWS profile was not found. Choose a configured AWS profile.")?;
            if let Some(role) = props.get("role_arn") {
                if props.contains_key("mfa_serial") {
                    return Err("This AWS role requires interactive MFA. Use a credential process or an IAM Identity Center profile.".into());
                }
                let source = required(props, "source_profile")?;
                chain.push((role, props));
                if source != current {
                    current = source;
                    continue;
                }
                if !props.contains_key("aws_access_key_id") {
                    return Err(
                        "An AWS profile can reference itself only when it has static credentials."
                            .into(),
                    );
                }
            }
            if let Some(key) = props.get("aws_access_key_id") {
                break Credentials::new(
                    key.clone(),
                    required(props, "aws_secret_access_key")?.to_owned(),
                    props.get("aws_session_token").cloned(),
                    None,
                )?;
            }
            if props.contains_key("sso_session") || props.contains_key("sso_start_url") {
                break self.sso_credentials(client, current, props).await?;
            }
            if let Some(command) = props.get("credential_process") {
                break credential_process(command).await?;
            }
            return Err("The AWS profile has no supported credentials.".into());
        };
        for (role, props) in chain.into_iter().rev() {
            let mut params = vec![
                ("Action", "AssumeRole"),
                ("Version", "2011-06-15"),
                ("RoleArn", role.as_str()),
                (
                    "RoleSessionName",
                    props
                        .get("role_session_name")
                        .map_or("SonicDB", String::as_str),
                ),
            ];
            for (key, parameter) in [
                ("external_id", "ExternalId"),
                ("duration_seconds", "DurationSeconds"),
            ] {
                if let Some(value) = props.get(key) {
                    params.push((parameter, value));
                }
            }
            let xml = api::signed(
                client,
                "sts",
                region,
                None,
                &super::sigv4::query(&params),
                &credentials,
            )
            .await?;
            let values = api::xml(&xml)?;
            credentials = Credentials::new(
                api::field(&values, "AccessKeyId")?,
                api::field(&values, "SecretAccessKey")?,
                Some(api::field(&values, "SessionToken")?),
                Some(
                    api::field(&values, "Expiration")?
                        .parse()
                        .map_err(|_| "Invalid STS expiration.")?,
                ),
            )?;
        }
        Ok(credentials)
    }

    async fn sso_credentials(
        &self,
        client: &reqwest::Client,
        profile: &str,
        props: &Properties,
    ) -> Result<Credentials, String> {
        let entry = self.sso_cache_entry(props)?;
        let region = entry.region;
        let expired = || {
            format!("AWS SSO login is required for profile '{profile}'. Choose Sign in with AWS SSO in SonicDB and try again.")
        };
        // One refresh per process, including when multiple profiles use the same token.
        let token = {
            let _lock = SSO_CACHE_WRITE.lock().await;
            let raw = Zeroizing::new(bounded_file(&entry.file, 64 * 1024).map_err(|_| expired())?);
            let mut cached: serde_json::Value =
                serde_json::from_str(&raw).map_err(|_| expired())?;
            let expires = cached["expiresAt"]
                .as_str()
                .and_then(cache_expiration)
                .ok_or_else(expired)?;
            let now = jiff::Timestamp::now();
            let refresh = expires.as_second() <= now.as_second() + 300;
            if refresh
                && ["refreshToken", "clientId", "clientSecret"]
                    .iter()
                    .all(|key| cached[key].is_string())
            {
                let url = api::url(&api::host("oidc", region)?, "/token");
                let request = serde_json::json!({
                    "grantType": "refresh_token", "refreshToken": cached["refreshToken"],
                    "clientId": cached["clientId"], "clientSecret": cached["clientSecret"]
                });
                let response = api::receive(
                    client
                        .post(url)
                        .header("content-type", "application/json")
                        .body(request.to_string()),
                )
                .await;
                match response {
                    Ok(response) => {
                        let refreshed: serde_json::Value =
                            serde_json::from_str(&response).map_err(|_| expired())?;
                        let seconds = refreshed["expiresIn"]
                            .as_i64()
                            .filter(|s| *s > 0)
                            .ok_or_else(expired)?;
                        let token = refreshed["accessToken"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or_else(expired)?;
                        let timestamp =
                            jiff::Timestamp::from_second(now.as_second().saturating_add(seconds))
                                .map_err(|_| expired())?;
                        cached["expiresAt"] = serde_json::Value::String(timestamp.to_string());
                        cached["accessToken"] = serde_json::Value::String(token.to_owned());
                        if refreshed["refreshToken"].is_string() {
                            cached["refreshToken"] = refreshed["refreshToken"].clone();
                        }
                        entry.save(&cached)?;
                    }
                    Err(_) if expires > now => {}
                    Err(_) => return Err(expired()),
                }
            } else if expires <= now {
                return Err(expired());
            }
            Zeroizing::new(
                cached["accessToken"]
                    .as_str()
                    .filter(|token| !token.is_empty())
                    .ok_or_else(expired)?
                    .to_owned(),
            )
        };
        let host = api::host("portal.sso", region)?;
        let role = required(props, "sso_role_name")?;
        let account = required(props, "sso_account_id")?;
        let query = super::sigv4::query(&[("role_name", role), ("account_id", account)]);
        let body = api::receive(
            client
                .get(api::url(&host, &format!("/federation/credentials?{query}")))
                .header("x-amz-sso_bearer_token", token.as_str()),
        )
        .await
        .map_err(|error| {
            if error.starts_with("AWS API request failed (HTTP 401") {
                expired()
            } else {
                error
            }
        })?;
        let response: serde_json::Value =
            serde_json::from_str(&body).map_err(|_| "Invalid AWS SSO credential response.")?;
        let fields = &response["roleCredentials"];
        let millis = fields["expiration"]
            .as_i64()
            .ok_or("AWS SSO did not return a credential expiration.")?;
        Credentials::new(
            api::json_field(fields, "accessKeyId")?,
            api::json_field(fields, "secretAccessKey")?,
            Some(api::json_field(fields, "sessionToken")?),
            Some(
                jiff::Timestamp::from_millisecond(millis)
                    .map_err(|_| "Invalid AWS SSO expiration.")?,
            ),
        )
    }
}

fn required<'a>(properties: &'a Properties, name: &str) -> Result<&'a str, String> {
    properties
        .get(name)
        .filter(|v| !v.is_empty())
        .map(String::as_str)
        .ok_or_else(|| format!("The AWS profile needs a value for {name}."))
}

pub(super) fn selected_profile(profile: &str) -> String {
    if !profile.is_empty() {
        return profile.to_owned();
    }
    env::var("AWS_PROFILE")
        .or_else(|_| env::var("AWS_DEFAULT_PROFILE"))
        .ok()
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "default".into())
}

pub(super) fn environment_credentials() -> Result<Option<Credentials>, String> {
    let Ok(id) = env::var("AWS_ACCESS_KEY_ID") else {
        return Ok(None);
    };
    Credentials::new(
        id,
        env::var("AWS_SECRET_ACCESS_KEY").unwrap_or_default(),
        env::var("AWS_SESSION_TOKEN").ok(),
        None,
    )
    .map(Some)
}

fn command_args(command: &str) -> Result<Vec<String>, String> {
    const INVALID: &str = "Invalid AWS credential_process command.";
    if command.chars().any(|ch| ch.is_control() && ch != '\t') {
        return Err(INVALID.into());
    }
    let mut args = Vec::new();
    let mut current = None::<String>;
    let mut quote = None;
    let mut chars = command.chars().peekable();
    while let Some(ch) = chars.next() {
        if quote.is_none() && matches!(ch, ' ' | '\t') {
            if let Some(arg) = current.take() {
                args.push(arg);
            }
            continue;
        }
        let arg = current.get_or_insert_with(String::new);
        match (quote, ch) {
            (None, '\'' | '"') => quote = Some(ch),
            (Some(open), close) if open == close => quote = None,
            (None, '\\') => arg.push(chars.next().ok_or(INVALID)?),
            // Python's POSIX shlex only unescapes a quote or backslash here.
            (Some('"'), '\\') if matches!(chars.peek(), Some('"' | '\\')) => {
                arg.push(chars.next().expect("peeked escape"));
            }
            _ => arg.push(ch),
        }
    }
    if let Some(arg) = current {
        args.push(arg);
    }
    if quote.is_some() || args.first().is_none_or(String::is_empty) {
        return Err(INVALID.into());
    }
    Ok(args)
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ProcessOutput {
    version: u8,
    access_key_id: String,
    secret_access_key: String,
    session_token: Option<String>,
    expiration: Option<String>,
}

async fn credential_process(command: &str) -> Result<Credentials, String> {
    let path = env::var_os("PATH");
    #[cfg(target_os = "macos")]
    let path = Some(
        env::join_paths(
            env::split_paths(
                path.as_deref()
                    .unwrap_or_else(|| OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin")),
            )
            .chain(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from)),
        )
        .map_err(|_| "Invalid PATH for AWS credential_process.")?,
    );
    credential_process_with_path(command, path.as_deref()).await
}

async fn credential_process_with_path(
    command: &str,
    path: Option<&OsStr>,
) -> Result<Credentials, String> {
    let args = command_args(command)?;
    let mut process = tokio::process::Command::new(&args[0]);
    if let Some(path) = path {
        process.env("PATH", path);
    }
    let mut child = process
        .args(&args[1..])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Could not start the AWS credential_process.")?;
    let mut output = Zeroizing::new(Vec::new());
    const LIMIT: u64 = 64 * 1024;
    child
        .stdout
        .take()
        .expect("piped stdout")
        .take(LIMIT + 1)
        .read_to_end(&mut output)
        .await
        .map_err(|_| "Could not read AWS credential_process output.")?;
    if output.len() as u64 > LIMIT {
        return Err("AWS credential_process output exceeds 64 KiB.".into());
    }
    if !child
        .wait()
        .await
        .map_err(|_| "Could not wait for AWS credential_process.")?
        .success()
    {
        return Err(
            "AWS credential_process failed. Verify the command in your AWS profile.".into(),
        );
    }
    let result: ProcessOutput =
        serde_json::from_slice(&output).map_err(|_| "Invalid AWS credential_process output.")?;
    if result.version != 1 {
        return Err("AWS credential_process must return Version 1 credentials.".into());
    }
    let expires = result
        .expiration
        .map(|s| s.parse())
        .transpose()
        .map_err(|_| "Invalid AWS credential_process expiration.")?;
    Credentials::new(
        result.access_key_id,
        result.secret_access_key,
        result.session_token,
        expires,
    )
}

#[tauri::command]
pub async fn list_aws_profiles() -> Result<Vec<AwsProfileSummary>, String> {
    tokio::task::spawn_blocking(|| {
        let profiles = Profiles::load()?;
        Ok(profiles
            .profiles
            .iter()
            .map(|(name, props)| {
                let source = profiles.sso_source(name);
                AwsProfileSummary {
                    name: name.clone(),
                    region: props.get("region").cloned(),
                    is_sso: source.is_some(),
                    has_role_arn: props.contains_key("role_arn"),
                    sso_session: source.and_then(|source| source.get("sso_session").cloned()),
                }
            })
            .collect())
    })
    .await
    .map_err(|_| "Could not read AWS profiles.")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_credentials_override_config_and_nested_settings_stay_scoped() {
        let mut config = Profiles::default();
        config.parse("[profile work]\nregion=us-west-2\ns3=\n  region=not-a-region\n[sso-session corp]\nsso_region=us-east-1", false);
        config.parse("[work]\naws_access_key_id=example", true);
        assert_eq!(config.region("work").as_deref(), Some("us-west-2"));
        assert_eq!(config.profiles["work"]["aws_access_key_id"], "example");
        assert_eq!(config.sso["corp"]["sso_region"], "us-east-1");
    }

    #[test]
    fn credential_process_preserves_quoted_arguments_without_shell_expansion() {
        let args = command_args(r#""/path with spaces/tool" "arg one" "$(echo example)""#).unwrap();
        assert_eq!(
            args,
            ["/path with spaces/tool", "arg one", "$(echo example)"]
        );
    }

    #[test]
    fn credential_process_accepts_aws_cli_quoting_and_escapes() {
        let command = r#"sh -c 'echo hi' path\ with\ spaces empty"" "" "a\"b\\c\$d" #literal"#;
        assert_eq!(
            command_args(command).unwrap(),
            [
                "sh",
                "-c",
                "echo hi",
                "path with spaces",
                "empty",
                "",
                r#"a"b\c\$d"#,
                "#literal"
            ]
        );
        for invalid in ["tool '", "tool \\", "'' argument"] {
            assert!(command_args(invalid).is_err());
        }
    }
}

#[cfg(test)]
mod credential_tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn credential_process_finds_helpers_on_the_augmented_path() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        for (name, script) in [
            (
                "sonicdb-test-provider",
                "#!/bin/sh\nexec sonicdb-test-helper \"$1\"\n",
            ),
            ("sonicdb-test-helper", "#!/bin/sh\nprintf '%s\\n' \"$1\"\n"),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = env::join_paths([Path::new("/usr/bin"), Path::new("/bin"), dir.path()]).unwrap();
        let credentials = credential_process_with_path(
            r#"sonicdb-test-provider '{"Version":1,"AccessKeyId":"PATHFIXTURE","SecretAccessKey":"example"}'"#,
            Some(&path),
        )
        .await
        .unwrap();
        assert_eq!(credentials.key.as_str(), "PATHFIXTURE");
    }

    #[tokio::test]
    async fn assumes_roles_in_source_order_and_reports_a_cycle() {
        let mut config = Profiles::default();
        config.parse("[profile base]\naws_access_key_id=EXAMPLE\naws_secret_access_key=example\n[profile middle]\nrole_arn=arn:aws:iam::123456789012:role/Mid\nsource_profile=base\n[profile work]\nrole_arn=arn:aws:iam::123456789012:role/Work\nsource_profile=middle\nexternal_id=example-id", false);
        const XML: &str = "<AssumeRoleResponse><Credentials><AccessKeyId>TEMPORARY</AccessKeyId><SecretAccessKey>example</SecretAccessKey><SessionToken>token</SessionToken><Expiration>2033-05-18T03:33:20Z</Expiration></Credentials></AssumeRoleResponse>";
        let (endpoint, requests) =
            super::super::tests::fixture(vec![("200 OK", XML), ("200 OK", XML)]).await;
        let client = api::client().unwrap();
        let credentials = api::TEST_ENDPOINT
            .scope(endpoint, config.resolve("work", "us-east-1", &client))
            .await
            .unwrap();
        assert_eq!(credentials.key.as_str(), "TEMPORARY");
        let requests = requests.await.unwrap();
        assert!(requests[0].contains("role%2FMid"));
        assert!(requests[1].contains("role%2FWork"));
        assert!(requests[1].contains("ExternalId=example-id"));
        config.parse("[profile middle]\nsource_profile=work", false);
        assert!(config
            .resolve("work", "us-east-1", &client)
            .await
            .err()
            .unwrap()
            .contains("cycle"));
    }

    #[tokio::test]
    async fn sso_refreshes_and_rewrites_the_cli_cache_then_uses_the_new_bearer() {
        let mut config = Profiles::default();
        config.parse("[profile work]\nsso_session=company\nsso_account_id=123456789012\nsso_role_name=ReadOnly\n[sso-session company]\nsso_region=us-east-1\nsso_start_url=https://example.awsapps.com/start", false);
        let dir = tempfile::tempdir().unwrap();
        config.root = Some(dir.path().to_owned());
        let folder = dir.path().join("sso/cache");
        std::fs::create_dir_all(&folder).unwrap();
        let cache = folder.join(format!(
            "{}.json",
            super::super::sigv4::hex(&Sha1::digest("company"))
        ));
        std::fs::write(&cache, r#"{"accessToken":"expired","expiresAt":"2000-01-01T00:00:00UTC","clientId":"example","clientSecret":"demo","refreshToken":"refresh"}"#).unwrap();
        let (endpoint, requests) = super::super::tests::fixture(vec![
            ("200 OK", r#"{"accessToken":"new-bearer","refreshToken":"new-refresh","expiresIn":3600}"#),
            ("200 OK", r#"{"roleCredentials":{"accessKeyId":"KEY","secretAccessKey":"example","sessionToken":"token","expiration":2000000000000}}"#),
        ]).await;
        let client = api::client().unwrap();
        let credentials = api::TEST_ENDPOINT
            .scope(endpoint, config.resolve("work", "us-east-1", &client))
            .await
            .unwrap();
        assert_eq!(credentials.key.as_str(), "KEY");
        let requests = requests.await.unwrap();
        assert!(requests[0].starts_with("POST /token "));
        assert!(requests[0].contains(r#""grantType":"refresh_token""#));
        assert!(requests[1].contains("x-amz-sso_bearer_token: new-bearer"));
        assert!(requests[1].contains("account_id=123456789012&role_name=ReadOnly"));
        let disk: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&cache).unwrap()).unwrap();
        assert_eq!(disk["refreshToken"], "new-refresh");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                cache.metadata().unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn credential_process_rejects_oversized_output() {
        let output = credential_process("/usr/bin/head -c 65537 /dev/zero").await;
        assert!(output.err().unwrap().contains("exceeds 64 KiB"));
    }
}

#[cfg(test)]
#[tokio::test]
async fn device_sign_in_writes_the_shared_cli_cache_for_a_source_profile() {
    let mut profiles = Profiles::default();
    profiles.parse("[profile role]\nrole_arn=arn:aws:iam::123456789012:role/Role\nsource_profile=work\n[profile work]\nsso_session=company\n[sso-session company]\nsso_region=us-east-1\nsso_start_url=https://example.awsapps.com/start", false);
    let dir = tempfile::tempdir().unwrap();
    profiles.root = Some(dir.path().into());
    let entry = profiles.sso_entry("role").unwrap().unwrap();
    let (endpoint, requests) = super::tests::fixture(vec![
        ("200 OK", r#"{"clientId":"client","clientSecret":"client-secret","clientSecretExpiresAt":2147483647}"#),
        ("200 OK", r#"{"deviceCode":"device","verificationUriComplete":"https://device.sso.us-east-1.amazonaws.com/?user_code=TEST","expiresIn":60,"interval":1}"#),
        ("400 Bad Request", r#"{"error":"authorization_pending"}"#),
        ("200 OK", r#"{"accessToken":"new-token","refreshToken":"new-refresh","expiresIn":3600}"#),
    ]).await;
    api::TEST_ENDPOINT
        .scope(
            endpoint,
            super::sso::device_login(&entry, |url| async move {
                assert_eq!(
                    url,
                    "https://device.sso.us-east-1.amazonaws.com/?user_code=TEST"
                );
                Ok(())
            }),
        )
        .await
        .unwrap();

    let filename = format!("{}.json", super::sigv4::hex(&Sha1::digest("company")));
    let file = dir.path().join("sso/cache").join(filename);
    let cached: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(cached["accessToken"], "new-token");
    assert_eq!(cached["refreshToken"], "new-refresh");
    assert_eq!(cached["clientSecret"], "client-secret");
    assert!(entry.expiration().unwrap() > jiff::Timestamp::now());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let requests = requests.await.unwrap();
    assert!(requests[0].starts_with("POST /client/register "));
    assert!(requests[1].contains(r#""startUrl":"https://example.awsapps.com/start""#));
    assert!(requests[3].contains(r#""deviceCode":"device""#));
}
