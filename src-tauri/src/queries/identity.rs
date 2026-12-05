//! Which server a session actually reached, so reconnecting through a
//! forwarded `localhost` cannot silently land on another cluster.
use serde::Serialize;
use std::collections::HashMap;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ServerIdentity {
    /// `pg_control_system().system_identifier`: fixed when a cluster is
    /// initialized and shared only with its physical replicas. `None` when
    /// the role may not read it.
    pub system_identifier: Option<String>,
    /// `pg_is_in_recovery()`: a standby rather than the primary.
    pub standby: Option<bool>,
    /// `inet_server_addr():inet_server_port()` as the server sees itself. A
    /// pod IP changes with every restart, so it is shown but never decisive
    /// while a system identifier is available.
    pub address: Option<String>,
    pub database: String,
}

impl ServerIdentity {
    /// Why `self` is not the server `previous` was, or `None` when nothing
    /// shows it moved.
    pub fn change_from(&self, previous: &Self) -> Option<String> {
        match (&previous.system_identifier, &self.system_identifier) {
            (Some(before), Some(now)) if before != now => {
                return Some(format!(
                    "This connection now reaches a different PostgreSQL cluster (system identifier {before} → {now})."
                ));
            }
            (Some(_), Some(_)) => {}
            // Without the identifier, the address is the only evidence left.
            _ => {
                if let (Some(before), Some(now)) = (&previous.address, &self.address) {
                    if before != now {
                        return Some(format!(
                            "This connection now reaches a different server address ({before} → {now}). It may be a restarted pod or another database."
                        ));
                    }
                }
            }
        }
        match (previous.standby, self.standby) {
            (Some(false), Some(true)) => {
                Some("This connection now reaches a standby instead of the primary.".into())
            }
            (Some(true), Some(false)) => {
                Some("This connection now reaches the primary instead of a standby.".into())
            }
            _ => None,
        }
    }
}

/// The server each profile reached first in this run of the app, per target.
/// Editing a profile's target starts over rather than warning about it.
#[derive(Default)]
pub(super) struct KnownServers(HashMap<String, (String, ServerIdentity)>);

impl KnownServers {
    /// Records `identity` for the profile and returns a warning when it is not
    /// the server the same target reached before. The new server becomes the
    /// known one, so the warning is given once rather than on every tab.
    pub fn observe(
        &mut self,
        profile: &str,
        target_key: &str,
        identity: &ServerIdentity,
    ) -> Option<String> {
        let warning = self
            .0
            .get(profile)
            .filter(|(target, _)| target == target_key)
            .and_then(|(_, known)| identity.change_from(known));
        self.0
            .insert(profile.into(), (target_key.into(), identity.clone()));
        warning
    }

    pub fn forget(&mut self, profile: &str) {
        self.0.remove(profile);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(id: Option<&str>, standby: bool, address: &str) -> ServerIdentity {
        ServerIdentity {
            system_identifier: id.map(Into::into),
            standby: Some(standby),
            address: Some(address.into()),
            database: "app".into(),
        }
    }

    #[test]
    fn a_restarted_pod_of_the_same_cluster_is_the_same_server() {
        let before = server(Some("7290"), false, "10.0.0.5:5432");
        let after = server(Some("7290"), false, "10.0.0.9:5432");
        assert_eq!(after.change_from(&before), None);
    }

    #[test]
    fn another_cluster_role_or_address_is_reported() {
        let primary = server(Some("7290"), false, "10.0.0.5:5432");
        assert!(server(Some("8811"), false, "10.0.0.5:5432")
            .change_from(&primary)
            .unwrap()
            .contains("7290 → 8811"));
        assert!(server(Some("7290"), true, "10.0.0.6:5432")
            .change_from(&primary)
            .unwrap()
            .contains("standby"));
        let hidden = server(None, false, "10.0.0.5:5432");
        assert!(server(None, false, "10.1.0.5:5432")
            .change_from(&hidden)
            .unwrap()
            .contains("10.0.0.5:5432 → 10.1.0.5:5432"));
    }

    #[test]
    fn a_change_is_reported_once_and_an_edited_target_starts_over() {
        let mut known = KnownServers::default();
        let dev = server(Some("1"), false, "10.0.0.5:5432");
        let prod = server(Some("2"), false, "10.0.0.5:5432");
        assert_eq!(known.observe("p", "target", &dev), None);
        assert_eq!(known.observe("p", "target", &dev), None);
        assert!(known.observe("p", "target", &prod).is_some());
        assert_eq!(known.observe("p", "target", &prod), None);
        assert_eq!(known.observe("p", "edited", &dev), None);
        known.forget("p");
        assert_eq!(known.observe("p", "edited", &prod), None);
    }
}
