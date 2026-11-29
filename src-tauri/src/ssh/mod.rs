pub mod forward;
#[cfg(test)]
pub(crate) mod live_tests;
pub mod model;
pub mod session;

use model::SshSettings;
use session::SshSession;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// A bastion session left open is production use nobody asked for, so it
/// expires on the same terms as a metadata connection.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(300);
pub const SWEEP_INTERVAL: Duration = Duration::from_secs(30);

struct Slot {
    // Held only while a session is being opened: two tabs connecting at once
    // must share one bastion login, not race to make two.
    session: Arc<tokio::sync::Mutex<Option<Arc<SshSession>>>>,
    last_used: Arc<Mutex<Instant>>,
}

impl Slot {
    fn new(now: Instant) -> Self {
        Self {
            session: Arc::new(tokio::sync::Mutex::new(None)),
            last_used: Arc::new(Mutex::new(now)),
        }
    }
    fn idle_since(&self) -> Instant {
        *self.last_used.lock().unwrap()
    }
    /// Whether anything still holds this session. Every consumer keeps a lease
    /// holding an `Arc` for as long as its database connection lives.
    fn in_use(&self) -> bool {
        match self.session.try_lock() {
            Ok(held) => held
                .as_ref()
                .is_some_and(|session| Arc::strong_count(session) > 1),
            // Being opened right now.
            Err(_) => true,
        }
    }
}

/// Take out sessions that are idle and unreferenced. They are collected rather
/// than dropped here: a session must never close while the registry is locked.
fn retire_idle(slots: &mut HashMap<String, Arc<Slot>>, now: Instant, retired: &mut Vec<Arc<Slot>>) {
    slots.retain(|_, slot| {
        let expired =
            !slot.in_use() && now.saturating_duration_since(slot.idle_since()) >= IDLE_TIMEOUT;
        if expired {
            retired.push(slot.clone());
        }
        !expired
    });
}

/// One consumer's reference to a session. Reset the idle clock before releasing
/// the reference, so a sweep cannot observe an unused session with an old clock.
/// Clones are consumers too; the manager itself holds only the underlying Arc.
#[derive(Clone)]
pub struct SshLease {
    session: Arc<SshSession>,
    last_used: Arc<Mutex<Instant>>,
}

impl std::ops::Deref for SshLease {
    type Target = SshSession;
    fn deref(&self) -> &Self::Target {
        &self.session
    }
}

impl Drop for SshLease {
    fn drop(&mut self) {
        *self.last_used.lock().unwrap() = Instant::now();
    }
}

#[derive(Default, Clone)]
pub struct SshManager {
    slots: Arc<Mutex<HashMap<String, Arc<Slot>>>>,
    // Set only by tests, which must neither read nor trust the developer's own
    // known_hosts. Production always resolves the user's file.
    known_hosts: Option<Arc<std::path::PathBuf>>,
}

impl SshManager {
    #[cfg(test)]
    pub(crate) fn with_known_hosts(path: std::path::PathBuf) -> Self {
        Self {
            known_hosts: Some(Arc::new(path)),
            ..Self::default()
        }
    }

    /// The profile's bastion session, opened if this is the first consumer.
    /// Every consumer gets the same session and opens its own channel on it.
    pub async fn session(
        &self,
        profile: &str,
        settings: &SshSettings,
        passphrase: Option<&str>,
        budget: Duration,
    ) -> Result<SshLease, String> {
        crate::connections::model::validate_id(profile)?;
        let now = Instant::now();
        let slot = {
            let mut retired = Vec::new();
            let mut slots = self.slots.lock().unwrap();
            retire_idle(&mut slots, now, &mut retired);
            let slot = slots
                .entry(profile.to_string())
                .or_insert_with(|| Arc::new(Slot::new(now)))
                .clone();
            *slot.last_used.lock().unwrap() = now;
            drop(slots);
            // Released only now that the registry lock is gone.
            drop(retired);
            slot
        };
        let mut held = slot.session.clone().lock_owned().await;
        if let Some(session) = held.as_ref() {
            // A bastion that dropped the session, or one the keepalive gave up
            // on, is replaced rather than handed out: a channel on it would
            // fail anyway, and less clearly.
            if !session.is_closed() && session.settings() == settings {
                return Ok(SshLease {
                    session: session.clone(),
                    last_used: slot.last_used.clone(),
                });
            }
            *held = None;
        }
        let known_hosts = match &self.known_hosts {
            Some(path) => path.as_ref().clone(),
            None => session::default_known_hosts()?,
        };
        let session =
            Arc::new(SshSession::connect(settings, passphrase, &known_hosts, budget).await?);
        *held = Some(session.clone());
        *slot.last_used.lock().unwrap() = Instant::now();
        Ok(SshLease {
            session,
            last_used: slot.last_used.clone(),
        })
    }

    /// Close every session idle and unreferenced for longer than the timeout.
    fn sweep(&self, now: Instant) -> usize {
        let mut retired = Vec::new();
        retire_idle(&mut self.slots.lock().unwrap(), now, &mut retired);
        let closed = retired.len();
        drop(retired);
        closed
    }

    pub fn start_idle_sweeper(self) {
        tauri::async_runtime::spawn(self.sweeping(SWEEP_INTERVAL));
    }

    async fn sweeping(self, interval: Duration) {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            self.sweep(Instant::now());
            crate::ssm::sweep();
        }
    }

    /// Drop a profile's bastion session. Connections already carrying one keep
    /// it until they close; nothing new is handed the old session.
    pub fn forget(&self, profile: &str) {
        let removed = self.slots.lock().unwrap().remove(profile);
        drop(removed);
    }

    pub fn close_all(&self) {
        let removed = std::mem::take(&mut *self.slots.lock().unwrap());
        drop(removed);
    }
}

/// Everything a profile needs to open its tunnel, resolved before the connect
/// budget starts so that opening it is what the budget covers — the same one
/// the user configured for reaching the database, not a second one beside it.
pub struct TunnelRequest {
    pub manager: SshManager,
    pub profile: String,
    pub settings: SshSettings,
    // Deliberately no Debug/Serialize: this type can carry a passphrase.
    pub passphrase: Option<String>,
    pub budget: Duration,
}

impl TunnelRequest {
    pub async fn open(&self) -> Result<SshLease, String> {
        self.manager
            .session(
                &self.profile,
                &self.settings,
                self.passphrase.as_deref(),
                self.budget,
            )
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manager_with(profile: &str, session: Option<Arc<SshSession>>, age: Duration) -> SshManager {
        let manager = SshManager::default();
        let slot = Arc::new(Slot::new(Instant::now() - age));
        *slot.session.try_lock().unwrap() = session;
        manager
            .slots
            .lock()
            .unwrap()
            .insert(profile.to_string(), slot);
        manager
    }

    #[test]
    fn an_idle_session_is_swept_and_a_referenced_one_is_kept() {
        let profile = uuid::Uuid::new_v4().to_string();
        let manager = manager_with(&profile, None, IDLE_TIMEOUT + Duration::from_secs(1));
        assert_eq!(manager.sweep(Instant::now()), 1);
        assert!(manager.slots.lock().unwrap().is_empty());

        // A slot whose session is still being opened is never swept.
        let manager = manager_with(&profile, None, IDLE_TIMEOUT + Duration::from_secs(1));
        let slot = manager.slots.lock().unwrap()[&profile].clone();
        let held = slot.session.clone().try_lock_owned().unwrap();
        assert_eq!(manager.sweep(Instant::now()), 0);
        drop(held);
        assert_eq!(manager.sweep(Instant::now()), 1);
    }

    #[test]
    fn a_session_inside_its_idle_window_is_kept() {
        let profile = uuid::Uuid::new_v4().to_string();
        let manager = manager_with(&profile, None, IDLE_TIMEOUT - Duration::from_secs(1));
        assert_eq!(manager.sweep(Instant::now()), 0);
        assert_eq!(manager.slots.lock().unwrap().len(), 1);
    }

    #[test]
    fn forgetting_and_closing_release_every_slot() {
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        let manager = manager_with(&first, None, Duration::ZERO);
        manager
            .slots
            .lock()
            .unwrap()
            .insert(second.clone(), Arc::new(Slot::new(Instant::now())));
        manager.forget(&first);
        assert_eq!(manager.slots.lock().unwrap().len(), 1);
        manager.close_all();
        assert!(manager.slots.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_session_is_never_opened_for_an_identifier_that_is_not_a_profile() {
        let manager = SshManager::default();
        let error = manager
            .session("../etc", &model::example(), None, Duration::from_secs(1))
            .await
            .err()
            .expect("an invalid identifier must never open a session");
        assert!(error.contains("connection identifier"), "{error}");
        assert!(manager.slots.lock().unwrap().is_empty());
    }
}
