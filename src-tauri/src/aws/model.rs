use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum AwsCaBundle {
    #[default]
    None,
    AwsRds,
    AwsRedshift,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum AwsService {
    #[default]
    RdsPostgres,
    AuroraPostgres,
    RedshiftProvisioned,
    RedshiftServerless,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum AwsAuthMode {
    #[default]
    Password,
    Iam,
    SecretsManager,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct AwsSettings {
    pub service: AwsService,
    pub auth: AwsAuthMode,
    pub region: String,
    pub profile: String,
    pub cluster_identifier: String,
    pub workgroup_name: String,
    pub auto_create_user: bool,
    pub db_groups: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub secret_id: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SsmSettings {
    pub target: String,
    pub region: String,
    pub aws_profile: String,
    pub plugin_path: String,
}

pub fn valid_region(value: &str) -> bool {
    let Some((prefix, rest)) = value.split_once('-') else {
        return false;
    };
    let Some((name, number)) = rest.rsplit_once('-') else {
        return false;
    };
    value.len() <= 40
        && prefix.len() == 2
        && prefix.bytes().all(|c| c.is_ascii_lowercase())
        && name
            .split('-')
            .all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_lowercase()))
        && !number.is_empty()
        && number.bytes().all(|c| c.is_ascii_digit())
}

pub fn endpoint(host: &str) -> Option<(AwsService, &str, &str)> {
    let domain = host
        .strip_suffix(".amazonaws.com.cn")
        .or_else(|| host.strip_suffix(".amazonaws.com"))?;
    let (address, service) = domain.rsplit_once('.')?;
    let (resource, region) = address.rsplit_once('.')?;
    let (identifier, suffix) = resource.split_once('.')?;
    if identifier.is_empty() || suffix.is_empty() || !valid_region(region) {
        return None;
    }
    let service = match service {
        "rds" if suffix.starts_with("cluster-") => AwsService::AuroraPostgres,
        "rds" => AwsService::RdsPostgres,
        "redshift" => AwsService::RedshiftProvisioned,
        "redshift-serverless" => AwsService::RedshiftServerless,
        _ => return None,
    };
    Some((service, region, identifier))
}

impl SsmSettings {
    pub fn validate(&self) -> Result<(), String> {
        if !(self.target.starts_with("i-") || self.target.starts_with("mi-"))
            || !self
                .target
                .split_once('-')
                .is_some_and(|(_, suffix)| !suffix.is_empty())
            || self.target.len() > 128
            || !self
                .target
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
        {
            return Err("Enter an EC2 instance ID or SSM managed node ID.".into());
        }
        if !self.region.is_empty() && !valid_region(&self.region) {
            return Err("Enter a valid SSM AWS region.".into());
        }
        if !self.aws_profile.is_empty() {
            crate::connections::model::validate_identity(
                "SSM AWS profile",
                &self.aws_profile,
                256,
            )?;
        }
        if !self.plugin_path.is_empty()
            && (!std::path::Path::new(&self.plugin_path).is_absolute()
                || self.plugin_path.len() > 4096
                || self.plugin_path.chars().any(char::is_control))
        {
            return Err("Choose an absolute path to session-manager-plugin.".into());
        }
        Ok(())
    }
}
