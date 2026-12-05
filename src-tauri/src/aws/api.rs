use super::{
    model::{valid_region, AwsService},
    sigv4, Credentials, DbAuth,
};
use std::collections::BTreeMap;
use zeroize::Zeroizing;

pub(super) fn host(service: &str, region: &str) -> Result<String, String> {
    if !valid_region(region) {
        return Err("Enter a valid AWS region.".into());
    }
    let suffix = if region.starts_with("cn-") {
        "amazonaws.com.cn"
    } else {
        "amazonaws.com"
    };
    Ok(format!("{service}.{region}.{suffix}"))
}

#[cfg(test)]
tokio::task_local! {
    pub(super) static TEST_ENDPOINT: String;
}

pub(super) fn url(host: &str, path: &str) -> String {
    #[cfg(test)]
    if let Ok(endpoint) = TEST_ENDPOINT.try_with(Clone::clone) {
        return format!("{endpoint}{path}");
    }
    format!("https://{host}{path}")
}

pub(super) fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|_| "Could not initialize the AWS HTTPS client.".into())
}

fn diagnostic_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub(super) async fn response(
    request: reqwest::RequestBuilder,
) -> Result<
    (
        reqwest::StatusCode,
        reqwest::header::HeaderMap,
        Zeroizing<String>,
    ),
    String,
> {
    response_with_limit(request, 256 * 1024).await
}

async fn response_with_limit(
    request: reqwest::RequestBuilder,
    limit: usize,
) -> Result<
    (
        reqwest::StatusCode,
        reqwest::header::HeaderMap,
        Zeroizing<String>,
    ),
    String,
> {
    let mut response = request
        .send()
        .await
        .map_err(|_| "Could not reach the AWS API over HTTPS.")?;
    let status = response.status();
    let mut body = Zeroizing::new(Vec::new());
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Could not read the AWS API response.")?
    {
        if body.len() + chunk.len() > limit {
            return Err("The AWS API response exceeds the size limit.".into());
        }
        body.extend_from_slice(&chunk);
    }
    let text = Zeroizing::new(String::from_utf8_lossy(&body).into_owned());
    Ok((status, response.headers().clone(), text))
}

pub(super) async fn receive(request: reqwest::RequestBuilder) -> Result<Zeroizing<String>, String> {
    receive_with_limit(request, 256 * 1024).await
}

pub(super) async fn receive_with_limit(
    request: reqwest::RequestBuilder,
    limit: usize,
) -> Result<Zeroizing<String>, String> {
    let (status, headers, text) = response_with_limit(request, limit).await?;
    if !status.is_success() {
        let json = serde_json::from_str::<serde_json::Value>(&text).ok();
        let fields = if text.trim_start().starts_with('<') {
            xml(&text).ok()
        } else {
            None
        };
        let json_field = |name: &str| json.as_ref()?.get(name)?.as_str();
        let xml_field = |name: &str| fields.as_ref()?.get(name).map(String::as_str);
        let header = |name: &str| headers.get(name)?.to_str().ok();
        let code = [
            header("x-amzn-errortype"),
            json_field("__type"),
            json_field("code"),
            json_field("Code"),
            json_field("error"),
            xml_field("Code"),
        ]
        .into_iter()
        .flatten()
        .filter_map(|code| code.split(':').next()?.rsplit('#').next())
        .find(|s| diagnostic_id(s));
        let request_id = [
            header("x-amzn-requestid"),
            header("x-amz-request-id"),
            xml_field("RequestId"),
            xml_field("RequestID"),
            json_field("requestId"),
            json_field("RequestId"),
        ]
        .into_iter()
        .flatten()
        .find(|s| diagnostic_id(s));
        let hint = match code {
            Some(
                "AccessDenied"
                | "AccessDeniedException"
                | "UnauthorizedOperation"
                | "UnauthorizedException",
            ) => "Check the AWS identity and IAM permissions for this operation.",
            Some(
                "ExpiredToken"
                | "ExpiredTokenException"
                | "InvalidClientTokenId"
                | "UnrecognizedClientException",
            ) => "Refresh the AWS login or session credentials and try again.",
            Some(
                "ClusterNotFound"
                | "ClusterNotFoundFault"
                | "ResourceNotFoundException"
                | "TargetNotConnected",
            ) => "Check the AWS region and the cluster, workgroup, or managed node identifier.",
            Some("RegionDisabledException") => "Enable STS in the selected AWS region.",
            _ => "Check the AWS profile, region and service settings.",
        };
        let mut message = format!("AWS API request failed (HTTP {}", status.as_u16());
        if let Some(code) = code {
            message.push_str(&format!(", {code}"));
        }
        message.push_str(&format!("). {hint}"));
        if let Some(id) = request_id {
            message.push_str(&format!(" Request ID: {id}."));
        }
        return Err(message);
    }
    Ok(text)
}

pub(super) async fn signed(
    client: &reqwest::Client,
    service: &str,
    region: &str,
    target: Option<&str>,
    body: &str,
    credentials: &Credentials,
) -> Result<Zeroizing<String>, String> {
    receive(signed_request(
        client,
        service,
        region,
        target,
        body,
        credentials,
    )?)
    .await
}

pub(super) fn signed_request(
    client: &reqwest::Client,
    service: &str,
    region: &str,
    target: Option<&str>,
    body: &str,
    credentials: &Credentials,
) -> Result<reqwest::RequestBuilder, String> {
    let host = host(service, region)?;
    let mut headers = BTreeMap::new();
    if let Some(target) = target {
        headers.insert("x-amz-target", target.to_owned());
        headers.insert("content-type", "application/x-amz-json-1.1".into());
    } else {
        headers.insert(
            "content-type",
            "application/x-www-form-urlencoded; charset=utf-8".into(),
        );
    }
    let headers = sigv4::headers(&host, region, service, body, headers, credentials);
    let mut request = client.post(url(&host, "/")).body(body.to_owned());
    for (name, value) in headers {
        request = request.header(name, value);
    }
    Ok(request)
}

pub(super) fn xml(body: &str) -> Result<BTreeMap<String, String>, String> {
    use quick_xml::{events::Event, Reader};
    let mut reader = Reader::from_str(body);
    reader.config_mut().trim_text(true);
    let mut values = BTreeMap::new();
    let mut tags = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => tags.push(e.local_name().as_ref().to_owned()),
            Ok(Event::End(_)) => {
                tags.pop();
            }
            Ok(Event::Text(e)) => {
                if let Some(tag) = tags.last() {
                    let text = e.into_inner();
                    values
                        .entry(tag.clone())
                        .or_insert_with(String::new)
                        .push_str(&text);
                }
            }
            Ok(Event::GeneralRef(e)) => {
                if let Some(tag) = tags.last() {
                    let entity = e.into_inner();
                    let encoded = format!("&{entity};");
                    let decoded = quick_xml::escape::unescape(&encoded)
                        .map_err(|_| "Invalid AWS XML reference.")?;
                    values
                        .entry(tag.clone())
                        .or_insert_with(String::new)
                        .push_str(&decoded);
                }
            }
            Ok(Event::Eof) if tags.is_empty() => return Ok(values),
            Ok(Event::Eof | Event::DocType(_)) | Err(_) => {
                return Err("Invalid AWS XML response.".into())
            }
            _ => {}
        }
    }
}

pub(super) fn field(fields: &BTreeMap<String, String>, name: &str) -> Result<String, String> {
    fields
        .get(name)
        .filter(|value| !value.is_empty())
        .cloned()
        .ok_or_else(|| format!("AWS did not return {name}."))
}

pub(super) fn json_field(fields: &serde_json::Value, name: &str) -> Result<String, String> {
    fields[name]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| format!("AWS did not return {name}."))
}

pub(super) async fn redshift(
    client: &reqwest::Client,
    draft: &crate::connections::model::ConnectionDraft,
    region: &str,
    credentials: &Credentials,
) -> Result<DbAuth, String> {
    let aws = draft.aws.as_ref().expect("Redshift IAM settings");
    let host = draft.endpoint_hostname().to_ascii_lowercase();
    let identifier = super::model::endpoint(&host)
        .filter(|(service, _, _)| *service == aws.service)
        .map_or("", |(_, _, id)| id);
    let (user, password, expires) = if aws.service == AwsService::RedshiftServerless {
        let workgroup = if aws.workgroup_name.is_empty() {
            identifier
        } else {
            &aws.workgroup_name
        };
        let mut request = serde_json::json!({ "dbName": draft.database, "durationSeconds": 900 });
        if workgroup.is_empty() {
            request["customDomainName"] = serde_json::Value::String(host);
        } else {
            request["workgroupName"] = serde_json::Value::String(workgroup.to_owned());
        }
        let response = signed(
            client,
            "redshift-serverless",
            region,
            Some("RedshiftServerless.GetCredentials"),
            &request.to_string(),
            credentials,
        )
        .await?;
        let json: serde_json::Value = serde_json::from_str(&response)
            .map_err(|_| "Invalid Redshift Serverless credential response.")?;
        let epoch = json["expiration"]
            .as_f64()
            .ok_or("Redshift Serverless did not return a credential expiration.")?;
        (
            json_field(&json, "dbUser")?,
            json_field(&json, "dbPassword")?,
            jiff::Timestamp::from_second(epoch as i64)
                .map_err(|_| "Invalid Redshift Serverless expiration.")?,
        )
    } else {
        let cluster = if aws.cluster_identifier.is_empty() {
            identifier
        } else {
            &aws.cluster_identifier
        };
        let explicit = !draft.username.is_empty();
        let action = if explicit {
            "GetClusterCredentials"
        } else {
            "GetClusterCredentialsWithIAM"
        };
        let mut params = vec![
            ("Action", action),
            ("Version", "2012-12-01"),
            ("ClusterIdentifier", cluster),
            ("DbName", draft.database.as_str()),
            ("DurationSeconds", "900"),
        ];
        let groups: Vec<_> = aws
            .db_groups
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .enumerate()
            .map(|(i, group)| (format!("DbGroups.DbGroup.{}", i + 1), group))
            .collect();
        if explicit {
            params.extend([
                ("DbUser", draft.username.as_str()),
                (
                    "AutoCreate",
                    if aws.auto_create_user {
                        "true"
                    } else {
                        "false"
                    },
                ),
            ]);
            params.extend(groups.iter().map(|(key, value)| (key.as_str(), *value)));
        }
        let response = signed(
            client,
            "redshift",
            region,
            None,
            &sigv4::query(&params),
            credentials,
        )
        .await?;
        let fields = xml(&response)?;
        (
            field(&fields, "DbUser")?,
            field(&fields, "DbPassword")?,
            field(&fields, "Expiration")?
                .parse()
                .map_err(|_| "Invalid Redshift credential expiration.")?,
        )
    };
    Ok(DbAuth {
        user,
        password: Zeroizing::new(password),
        expires: Some(expires),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xml_response_preserves_escaped_password_characters() {
        let xml = "<Response><DbPassword>a&amp;b&lt;c&#x2B;</DbPassword></Response>";
        assert_eq!(
            field(&super::xml(xml).unwrap(), "DbPassword").unwrap(),
            "a&b<c+"
        );
    }
}
