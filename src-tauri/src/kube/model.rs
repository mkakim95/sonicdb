use serde::{Deserialize, Serialize};

/// A route through `kubectl port-forward`. The profile's port is the remote
/// port on the pod or service; its host only names the server for TLS and
/// display, because every byte travels through the Kubernetes API server.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct KubeSettings {
    /// Empty uses the kubeconfig's current context.
    pub context: String,
    /// Empty uses the context's namespace, or `default`.
    pub namespace: String,
    /// `svc/name`, `pod/name`, `deployment/name`, `statefulset/name`, or a
    /// label selector such as `app=postgres`.
    pub target: String,
    /// Empty uses `KUBECONFIG` or `~/.kube/config`.
    pub kubeconfig: String,
    /// Empty searches `PATH` and the usual install locations.
    pub kubectl_path: String,
}

const KINDS: &[&str] = &[
    "po",
    "pod",
    "pods",
    "svc",
    "service",
    "services",
    "deploy",
    "deployment",
    "deployments",
    "sts",
    "statefulset",
    "statefulsets",
    "rs",
    "replicaset",
    "replicasets",
];

pub(crate) const TARGET_HELP: &str =
    "Enter svc/name, pod/name, deployment/name, statefulset/name, or a label selector such as app=postgres.";

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Target<'a> {
    /// A `kind/name` that `kubectl port-forward` accepts as is.
    Resource(&'a str),
    /// A label selector resolved to one running pod at every start.
    Selector(&'a str),
}

fn dns_subdomain(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 253
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b".-".contains(&c))
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.ends_with(|c: char| c.is_ascii_alphanumeric())
}

pub(crate) fn valid_namespace(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.ends_with(|c: char| c.is_ascii_alphanumeric())
}

/// Selector keys may carry a DNS prefix (`app.kubernetes.io/name=db`), so a
/// slash alone does not make a resource: only a known kind before it does.
pub(crate) fn parse_target(target: &str) -> Result<Target<'_>, String> {
    if let Some((kind, name)) = target.split_once('/') {
        if KINDS.contains(&kind.to_ascii_lowercase().as_str()) {
            return dns_subdomain(name)
                .then_some(Target::Resource(target))
                .ok_or_else(|| TARGET_HELP.into());
        }
    }
    let operator = target.contains('=') || target.contains('!') || target.contains(" in ");
    let selector = target.len() <= 1024
        && operator
        && !target.starts_with('-')
        && target.bytes().any(|c| c.is_ascii_alphanumeric())
        && target
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_./=!,() ".contains(&c));
    selector
        .then_some(Target::Selector(target))
        .ok_or_else(|| TARGET_HELP.into())
}

fn local_path(value: &str) -> bool {
    std::path::Path::new(value).is_absolute()
        && value.len() <= 4096
        && !value.chars().any(char::is_control)
}

impl KubeSettings {
    pub fn validate(&self) -> Result<(), String> {
        if !self.context.is_empty() {
            crate::connections::model::validate_identity("Kubernetes context", &self.context, 256)?;
        }
        if !self.namespace.is_empty() && !valid_namespace(&self.namespace) {
            return Err("Enter a valid Kubernetes namespace.".into());
        }
        parse_target(&self.target)?;
        if !self.kubeconfig.is_empty() && !local_path(&self.kubeconfig) {
            return Err("Choose an absolute path to the kubeconfig file.".into());
        }
        if !self.kubectl_path.is_empty() && !local_path(&self.kubectl_path) {
            return Err("Choose an absolute path to kubectl.".into());
        }
        Ok(())
    }

    /// What decides which server is on the other end. The executable that
    /// opens the route is local configuration and never part of it.
    pub fn route_identity(&self) -> (&str, &str, &str, &str) {
        (
            &self.context,
            &self.namespace,
            &self.target,
            &self.kubeconfig,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn targets_distinguish_resources_from_label_selectors() {
        assert_eq!(
            parse_target("svc/postgres").unwrap(),
            Target::Resource("svc/postgres")
        );
        assert_eq!(
            parse_target("statefulset/pg-0.db").unwrap(),
            Target::Resource("statefulset/pg-0.db")
        );
        assert_eq!(
            parse_target("app.kubernetes.io/name=postgres").unwrap(),
            Target::Selector("app.kubernetes.io/name=postgres")
        );
        assert_eq!(
            parse_target("app=db,tier in (primary)").unwrap(),
            Target::Selector("app=db,tier in (primary)")
        );
        for invalid in [
            "",
            "postgres",
            "svc/",
            "svc/Postgres",
            "svc/pg;rm",
            "-app=db",
            "--kubeconfig=/tmp/x",
            "app=db\n",
            "app=$(id)",
        ] {
            assert!(parse_target(invalid).is_err(), "accepted {invalid:?}");
        }
    }

    #[test]
    fn settings_reject_unsafe_paths_and_names() {
        let valid = KubeSettings {
            target: "svc/postgres".into(),
            ..Default::default()
        };
        assert!(valid.validate().is_ok());
        for settings in [
            KubeSettings {
                namespace: "Prod".into(),
                ..valid.clone()
            },
            KubeSettings {
                namespace: "-prod".into(),
                ..valid.clone()
            },
            KubeSettings {
                context: "ctx\n".into(),
                ..valid.clone()
            },
            KubeSettings {
                kubeconfig: "relative/config".into(),
                ..valid.clone()
            },
            KubeSettings {
                kubectl_path: "kubectl".into(),
                ..valid.clone()
            },
        ] {
            assert!(settings.validate().is_err(), "accepted {settings:?}");
        }
        assert!(KubeSettings {
            context: "arn:aws:eks:us-east-1:123456789012:cluster/prod".into(),
            namespace: "data-1".into(),
            kubeconfig: "/Users/example/.kube/config".into(),
            ..valid
        }
        .validate()
        .is_ok());
    }
}
