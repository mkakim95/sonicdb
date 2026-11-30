//! Versioned connection metadata transfer. The backup never accesses the credential vault.
use super::model::ConnectionDraft;
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{Read, Write},
    path::Path,
};

const VERSION: u32 = 1;
const MAX_PROFILES: usize = 1_000;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const INVALID: &str = "Choose a valid SonicDB connection profiles JSON file.";
const TOO_LARGE: &str = "A profile backup can contain up to 1,000 profiles and 16 MiB.";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Backup {
    version: u32,
    profiles: Vec<ConnectionDraft>,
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
    if let Some(pem) = &draft.ca_certificate_pem {
        draft.ca_certificate_pem = Some(public_ca(pem)?);
    }
    Ok(draft)
}

pub(super) fn parse(bytes: &[u8]) -> Result<Vec<ConnectionDraft>, String> {
    if bytes.len() > MAX_BYTES {
        return Err(TOO_LARGE.into());
    }
    let backup: Backup =
        serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
            .map_err(|_| INVALID)?;
    if backup.version != VERSION {
        return Err("This connection profiles file uses an unsupported version.".into());
    }
    if backup.profiles.len() > MAX_PROFILES {
        return Err(TOO_LARGE.into());
    }
    if backup.profiles.is_empty() {
        return Err("The file contains no connection profiles.".into());
    }
    backup.profiles.into_iter().map(portable).collect()
}

pub(super) fn encode(drafts: Vec<ConnectionDraft>) -> Result<Vec<u8>, String> {
    if drafts.len() > MAX_PROFILES {
        return Err(TOO_LARGE.into());
    }
    if drafts.is_empty() {
        return Err("There are no connection profiles to export.".into());
    }
    let profiles = drafts.into_iter().map(portable).collect::<Result<_, _>>()?;
    let mut bytes = serde_json::to_vec_pretty(&Backup {
        version: VERSION,
        profiles,
    })
    .map_err(|_| "Could not prepare the connection profiles file.")?;
    if bytes.len() >= MAX_BYTES {
        return Err(TOO_LARGE.into());
    }
    bytes.push(b'\n');
    Ok(bytes)
}

pub(super) fn read(path: &Path) -> Result<Vec<ConnectionDraft>, String> {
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
