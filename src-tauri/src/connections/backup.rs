//! Versioned connection metadata transfer. The backup never accesses the credential vault.
use super::model::ConnectionDraft;
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{Read, Write},
    path::Path,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ConnectionColor {
    Red,
    Orange,
    Yellow,
    Green,
    Blue,
    Violet,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ProfileColor {
    pub id: String,
    pub color: Option<ConnectionColor>,
}

pub(super) type PortableProfile = (ConnectionDraft, Option<ConnectionColor>);
const MAX_PROFILES: usize = 1_000;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const INVALID: &str = "Choose a valid SonicDB connection profiles JSON file.";
const TOO_LARGE: &str = "A profile backup can contain up to 1,000 profiles and 16 MiB.";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Backup {
    version: u32,
    profiles: Vec<ConnectionDraft>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    colors: Vec<Option<ConnectionColor>>,
}

fn public_ca(pem: &str) -> Result<String, String> {
    const BEGIN: &str = "-----BEGIN CERTIFICATE-----";
    const END: &str = "-----END CERTIFICATE-----";
    // Preserve certificates themselves and discard everything between PEM blocks.
    let mut output = String::new();
    for segment in pem.split(BEGIN).skip(1) {
        let (body, _) = segment.split_once(END).ok_or(INVALID)?;
        if !body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+/=\r\n".contains(&b))
        {
            return Err(INVALID.into());
        }
        output.push_str(BEGIN);
        output.push_str(body);
        output.push_str(END);
        output.push('\n');
    }
    super::postgres_tls::ca_certificates(&output)?;
    Ok(output)
}

fn portable(mut draft: ConnectionDraft) -> Result<ConnectionDraft, String> {
    draft.id = None;
    // A backup can name an AWS profile, but only local configuration can
    // select an executable for Session Manager.
    if let Some(ssm) = &mut draft.ssm {
        ssm.plugin_path.clear();
    }
    // Bind Secrets Manager credentials locally after import. A portable file
    // can specify any database destination and must not select a password.
    if let Some(aws) = &mut draft.aws {
        aws.secret_id = None;
    }
    if let Some(kube) = &mut draft.kube {
        kube.kubectl_path.clear();
    }
    if let Some(pem) = &draft.ca_certificate_pem {
        draft.ca_certificate_pem = Some(public_ca(pem)?);
    }
    Ok(draft)
}

pub(super) fn parse(bytes: &[u8]) -> Result<Vec<PortableProfile>, String> {
    if bytes.len() > MAX_BYTES {
        return Err(TOO_LARGE.into());
    }
    let backup: Backup =
        serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
            .map_err(|_| INVALID)?;
    if !matches!(backup.version, 1 | 2) {
        return Err("This connection profiles file uses an unsupported version.".into());
    }
    if backup.profiles.len() > MAX_PROFILES {
        return Err(TOO_LARGE.into());
    }
    if backup.profiles.is_empty() {
        return Err("The file contains no connection profiles.".into());
    }
    if !backup.colors.is_empty() && backup.colors.len() != backup.profiles.len() {
        return Err(INVALID.into());
    }
    backup
        .profiles
        .into_iter()
        .enumerate()
        .map(|(index, draft)| {
            Ok((
                portable(draft)?,
                backup.colors.get(index).copied().flatten(),
            ))
        })
        .collect()
}

pub(super) fn encode(
    drafts: Vec<ConnectionDraft>,
    colors: Vec<ProfileColor>,
) -> Result<Vec<u8>, String> {
    if drafts.len() > MAX_PROFILES {
        return Err(TOO_LARGE.into());
    }
    if drafts.is_empty() {
        return Err("There are no connection profiles to export.".into());
    }
    let by_id: std::collections::HashMap<_, _> = colors
        .into_iter()
        .filter_map(|entry| entry.color.map(|color| (entry.id, color)))
        .collect();
    let mut colors: Vec<_> = drafts
        .iter()
        .map(|draft| draft.id.as_ref().and_then(|id| by_id.get(id).copied()))
        .collect();
    if colors.iter().all(Option::is_none) {
        colors.clear();
    }
    let profiles = drafts.into_iter().map(portable).collect::<Result<_, _>>()?;
    let mut bytes = serde_json::to_vec_pretty(&Backup {
        version: if colors.is_empty() { 1 } else { 2 },
        colors,
        profiles,
    })
    .map_err(|_| "Could not prepare the connection profiles file.")?;
    if bytes.len() >= MAX_BYTES {
        return Err(TOO_LARGE.into());
    }
    bytes.push(b'\n');
    Ok(bytes)
}

pub(super) fn read(path: &Path) -> Result<Vec<PortableProfile>, String> {
    if !path.is_file() {
        return Err(INVALID.into());
    }
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes))
        .map_err(|_| "Could not read the connection profiles file.")?;
    parse(&bytes)
}

pub(super) fn write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or("Choose a destination for connection profiles.")?;
    let error = "Could not save the connection profiles file.";
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|_| error)?;
    file.write_all(bytes).map_err(|_| error)?;
    file.as_file().sync_all().map_err(|_| error)?;
    file.persist(path).map_err(|_| error)?;
    Ok(())
}
