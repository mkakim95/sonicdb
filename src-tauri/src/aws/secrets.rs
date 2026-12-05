use super::{api, model::valid_region, Credentials, DbAuth};
use serde::Deserialize;
use zeroize::Zeroizing;

pub(super) fn arn_region(id: &str) -> Result<Option<&str>, String> {
    if !id.starts_with("arn:") {
        return Ok(None);
    }
    let mut parts = id.splitn(7, ':');
    match (
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
    ) {
        (
            Some("arn"),
            Some(partition),
            Some("secretsmanager"),
            Some(region),
            Some(account),
            Some("secret"),
            Some(name),
        ) if (partition == "aws" || partition.starts_with("aws-"))
            && valid_region(region)
            && account.len() == 12
            && account.bytes().all(|c| c.is_ascii_digit())
            && !name.is_empty() =>
        {
            Ok(Some(region))
        }
        _ => Err("Enter a valid AWS Secrets Manager secret ARN or name.".into()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SecretResponse {
    secret_string: Option<String>,
}

#[derive(Deserialize)]
struct DatabaseSecret {
    username: Option<String>,
    password: String,
}

pub(super) async fn get(
    client: &reqwest::Client,
    credentials: &Credentials,
    region: &str,
    id: &str,
    username: &str,
) -> Result<DbAuth, String> {
    let response = api::signed(
        client,
        "secretsmanager",
        region,
        Some("secretsmanager.GetSecretValue"),
        &serde_json::json!({ "SecretId": id, "VersionStage": "AWSCURRENT" }).to_string(),
        credentials,
    )
    .await?;
    let response: SecretResponse =
        serde_json::from_str(&response).map_err(|_| "Invalid AWS Secrets Manager response.")?;
    let secret = Zeroizing::new(
        response
            .secret_string
            .ok_or("The AWS secret must contain a text value (SecretString).")?,
    );
    let (user, password) = if secret.trim_start().starts_with('{')
        && serde_json::from_str::<serde::de::IgnoredAny>(&secret).is_ok()
    {
        let DatabaseSecret {
            username: secret_user,
            password,
        } = serde_json::from_str(&secret).map_err(|_| {
            "The AWS secret must contain a JSON password field with a string value."
        })?;
        let user = if username.is_empty() {
            secret_user.unwrap_or_default()
        } else {
            username.to_owned()
        };
        (user, Zeroizing::new(password))
    } else {
        (username.to_owned(), secret)
    };
    if user.is_empty() {
        return Err("Enter a database username or add a username to the AWS secret.".into());
    }
    crate::connections::model::validate_identity("Database username", &user, 256)?;
    if password.is_empty() || password.contains('\0') {
        return Err("The AWS secret contains an empty or invalid database password.".into());
    }
    Ok(DbAuth {
        user,
        password,
        expires: None,
    })
}
