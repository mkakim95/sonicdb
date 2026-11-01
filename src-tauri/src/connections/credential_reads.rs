use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

const UNAVAILABLE: &str = "Saved password access is unavailable. Restart SonicDB.";
const PENDING: &str = "macOS is still waiting for permission to use a saved password. Answer the existing Keychain dialog, then try again. Choose Always Allow to remember access for this app build.";

#[derive(Default)]
struct ReadRequest {
    result: Mutex<Option<Result<String, String>>>,
    completed: Condvar,
}

/// Process-local passwords and outstanding reads. ProfileStore is reopened
/// for each command, so this state must outlive any one store instance.
/// Only successful reads are cached; failures remain retryable. Nothing here
/// writes secrets to disk or changes the Keychain's access controls.
#[derive(Default)]
pub(super) struct CredentialReads {
    entries: Mutex<BTreeMap<String, Arc<ReadRequest>>>,
}

impl CredentialReads {
    pub(super) fn shared() -> &'static Self {
        static READS: OnceLock<CredentialReads> = OnceLock::new();
        READS.get_or_init(Self::default)
    }

    pub(super) fn get(
        &self,
        reference: &str,
        timeout: Duration,
        read: impl FnOnce() -> Result<String, String> + Send + 'static,
    ) -> Result<String, String> {
        let deadline = Instant::now() + timeout;
        let request = {
            let mut entries = self.entries.lock().map_err(|_| UNAVAILABLE)?;
            if let Some(request) = entries.get(reference) {
                request.clone()
            } else {
                let request = Arc::new(ReadRequest::default());
                let worker = request.clone();
                std::thread::Builder::new()
                    .name("keychain-read".into())
                    .spawn(move || {
                        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(read))
                            .unwrap_or_else(|_| Err(UNAVAILABLE.into()));
                        if let Ok(mut answer) = worker.result.lock() {
                            *answer = Some(result);
                            worker.completed.notify_all();
                        }
                    })
                    .map_err(|_| "Could not start saved password access.")?;
                entries.insert(reference.into(), request.clone());
                request
            }
        };
        // Each caller waits on the same request with its own deadline. Waiting
        // releases the request lock and never holds the map lock, so cached
        // passwords for other connections remain immediately available.
        let result = request.result.lock().map_err(|_| UNAVAILABLE)?;
        let (result, _) = request
            .completed
            .wait_timeout_while(
                result,
                deadline.saturating_duration_since(Instant::now()),
                |answer| answer.is_none(),
            )
            .map_err(|_| UNAVAILABLE)?;
        // Keep the request alive after timeout: a late Allow still belongs to
        // it, and Retry must not create another system dialog.
        let answer = result.clone().ok_or(PENDING)?;
        drop(result);
        if answer.is_err() {
            let mut entries = self.entries.lock().map_err(|_| UNAVAILABLE)?;
            // Another caller may already have replaced this failed request.
            if entries
                .get(reference)
                .is_some_and(|current| Arc::ptr_eq(current, &request))
            {
                entries.remove(reference);
            }
        }
        answer
    }

    /// Only successful changes replace/detach the request. A denied write
    /// must not lose an existing permission dialog's eventual answer, while
    /// a late answer must never repopulate a deleted/replaced cache entry.
    pub(super) fn change(
        &self,
        reference: &str,
        password: Option<&str>,
        action: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let mut entries = self.entries.lock().map_err(|_| UNAVAILABLE)?;
        action()?;
        entries.remove(reference);
        if let Some(secret) = password {
            entries.insert(
                reference.into(),
                Arc::new(ReadRequest {
                    result: Mutex::new(Some(Ok(secret.into()))),
                    completed: Condvar::new(),
                }),
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Arc, Barrier};

    const WAIT: Duration = Duration::from_secs(2);

    #[test]
    fn an_allowed_password_is_reused_without_requesting_access_again() {
        let reads = CredentialReads::default();
        assert_eq!(
            reads.get("one", WAIT, || Ok("secret".into())).unwrap(),
            "secret"
        );
        assert_eq!(
            reads
                .get("one", WAIT, || Err("another system prompt".into()))
                .unwrap(),
            "secret"
        );
        assert_eq!(
            reads.get("two", WAIT, || Ok("different".into())).unwrap(),
            "different"
        );
    }

    #[test]
    fn a_late_answer_survives_timeout_without_a_second_system_prompt() {
        let reads = CredentialReads::default();
        let (answer, wait) = mpsc::channel();
        assert!(reads
            .get("one", Duration::ZERO, move || wait.recv().unwrap())
            .is_err());
        assert!(reads
            .get("one", Duration::ZERO, || Err("duplicate prompt".into()))
            .is_err());
        answer.send(Ok("late-secret".into())).unwrap();
        assert_eq!(
            reads
                .get("one", WAIT, || Err("duplicate prompt".into()))
                .unwrap(),
            "late-secret"
        );
    }

    #[test]
    fn concurrent_callers_share_the_same_permission_request() {
        let reads = Arc::new(CredentialReads::default());
        let barrier = Arc::new(Barrier::new(5));
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        std::thread::scope(|scope| {
            for _ in 0..4 {
                let reads = reads.clone();
                let barrier = barrier.clone();
                let count = count.clone();
                scope.spawn(move || {
                    barrier.wait();
                    assert_eq!(
                        reads
                            .get("one", WAIT, move || {
                                if count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                                    Ok("secret".into())
                                } else {
                                    Err("duplicate prompt".into())
                                }
                            })
                            .unwrap(),
                        "secret"
                    );
                });
            }
            barrier.wait();
        });
    }

    #[test]
    fn a_denied_read_can_be_retried() {
        let reads = CredentialReads::default();
        assert_eq!(
            reads.get("one", WAIT, || Err("denied".into())).unwrap_err(),
            "denied"
        );
        assert_eq!(
            reads.get("one", WAIT, || Ok("allowed".into())).unwrap(),
            "allowed"
        );
    }
    #[test]
    fn a_saved_or_replaced_password_is_available_without_another_read() {
        let reads = CredentialReads::default();
        reads.change("one", Some("old"), || Ok(())).unwrap();
        assert_eq!(
            reads
                .get("one", WAIT, || Err("unexpected prompt".into()))
                .unwrap(),
            "old"
        );
        reads.change("one", Some("new"), || Ok(())).unwrap();
        assert_eq!(
            reads
                .get("one", WAIT, || Err("unexpected prompt".into()))
                .unwrap(),
            "new"
        );
    }

    #[test]
    fn deleting_a_password_does_not_return_the_cached_secret() {
        let reads = CredentialReads::default();
        reads.get("one", WAIT, || Ok("old".into())).unwrap();
        reads.change("one", None, || Ok(())).unwrap();
        assert_eq!(
            reads
                .get("one", WAIT, || Err("missing".into()))
                .unwrap_err(),
            "missing"
        );
    }

    #[test]
    fn failed_changes_do_not_remember_unsaved_passwords_or_forget_existing_access() {
        let reads = CredentialReads::default();
        reads.get("one", WAIT, || Ok("old".into())).unwrap();
        assert_eq!(
            reads
                .change("one", Some("unsaved"), || Err("write denied".into()))
                .unwrap_err(),
            "write denied"
        );
        assert_eq!(
            reads
                .get("one", WAIT, || Err("unexpected read".into()))
                .unwrap(),
            "old"
        );
        reads.get("one", WAIT, || Ok("old".into())).unwrap();
        assert!(reads
            .change("one", None, || Err("delete denied".into()))
            .is_err());
        assert_eq!(
            reads
                .get("one", WAIT, || Err("unexpected read".into()))
                .unwrap(),
            "old"
        );
    }

    #[test]
    fn a_late_read_cannot_resurrect_a_deleted_or_replaced_password() {
        for replacement in [None, Some("new")] {
            let reads = CredentialReads::default();
            let (answer, wait) = mpsc::channel();
            let (finished, completion) = mpsc::channel();
            assert!(reads
                .get("one", Duration::ZERO, move || {
                    wait.recv().unwrap();
                    finished.send(()).unwrap();
                    Ok("old".into())
                })
                .is_err());
            reads.change("one", replacement, || Ok(())).unwrap();
            answer.send(()).unwrap();
            completion.recv_timeout(WAIT).unwrap();
            let result = reads.get("one", WAIT, || Err("missing".into()));
            match replacement {
                Some(secret) => assert_eq!(result.unwrap(), secret),
                None => assert_eq!(result.unwrap_err(), "missing"),
            }
        }
    }

    #[test]
    fn clearing_one_reference_keeps_other_passwords_available() {
        let reads = CredentialReads::default();
        reads.change("one", Some("first"), || Ok(())).unwrap();
        reads.change("two", Some("second"), || Ok(())).unwrap();
        reads.change("one", None, || Ok(())).unwrap();
        assert_eq!(
            reads
                .get("two", WAIT, || Err("unexpected prompt".into()))
                .unwrap(),
            "second"
        );
    }
    #[test]
    fn a_pending_prompt_does_not_block_an_already_available_password() {
        let reads = Arc::new(CredentialReads::default());
        reads.change("ready", Some("available"), || Ok(())).unwrap();
        let (started, start) = mpsc::channel();
        let (answer, wait) = mpsc::channel();
        let (completed, completion) = mpsc::channel();
        std::thread::scope(|scope| {
            let pending = reads.clone();
            scope.spawn(move || {
                pending.get("pending", WAIT, move || {
                    started.send(()).unwrap();
                    wait.recv().unwrap();
                    Ok("late".into())
                })
            });
            start.recv_timeout(WAIT).unwrap();
            scope.spawn(|| {
                completed
                    .send(reads.get("ready", Duration::ZERO, || Err("unexpected read".into())))
                    .unwrap();
            });
            let result = completion.recv_timeout(Duration::from_millis(250));
            answer.send(()).unwrap();
            assert_eq!(
                result
                    .expect("cached password blocked by another prompt")
                    .unwrap(),
                "available"
            );
        });
    }

    #[test]
    fn a_failed_change_keeps_the_existing_permission_request_alive() {
        let reads = CredentialReads::default();
        let (answer, wait) = mpsc::channel();
        assert!(reads
            .get("one", Duration::ZERO, move || wait.recv().unwrap())
            .is_err());
        assert!(reads
            .change("one", Some("new"), || Err("Keychain is busy".into()))
            .is_err());
        answer.send(Ok("allowed".into())).unwrap();
        assert_eq!(
            reads
                .get("one", WAIT, || Err("duplicate prompt".into()))
                .unwrap(),
            "allowed"
        );
    }
}
