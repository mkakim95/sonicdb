use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::Mutex;
use tokio::sync::oneshot;
use uuid::Uuid;

const CANCELLED: &str = "Connection test cancelled.";

#[derive(Default)]
struct Registry {
    running: HashMap<Uuid, Option<oneshot::Sender<()>>>,
    // Tauri can schedule the cancellation before the async test starts.
    early: VecDeque<Uuid>,
}

#[derive(Default)]
pub(super) struct ProbeCancellation(Mutex<Registry>);

struct Registration<'a> {
    probes: &'a ProbeCancellation,
    id: Uuid,
}
impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.probes.0.lock().unwrap().running.remove(&self.id);
    }
}

impl ProbeCancellation {
    pub(super) fn cancel(&self, id: Uuid) {
        let mut registry = self.0.lock().unwrap();
        if let Some(sender) = registry.running.get_mut(&id) {
            // Keep the slot registered until its probe drops. A second
            // cancellation must not affect a later operation.
            if let Some(sender) = sender.take() {
                let _ = sender.send(());
            }
        } else if !registry.early.contains(&id) {
            if registry.early.len() == 32 {
                registry.early.pop_front();
            }
            registry.early.push_back(id);
        }
    }

    pub(super) async fn run<T>(
        &self,
        id: Uuid,
        probe: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let receiver = {
            let mut registry = self.0.lock().unwrap();
            if let Some(index) = registry.early.iter().position(|key| *key == id) {
                registry.early.remove(index);
                return Err(CANCELLED.into());
            }
            if registry.running.contains_key(&id) {
                return Err("This connection test is already running.".into());
            }
            let (sender, receiver) = oneshot::channel();
            registry.running.insert(id, Some(sender));
            receiver
        };
        let _registration = Registration { probes: self, id };
        tokio::select! {
            biased;
            _ = receiver => Err(CANCELLED.into()),
            result = probe => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    #[tokio::test]
    async fn cancellation_closes_the_probe_transport_and_ignores_other_tests() {
        let probes = ProbeCancellation::default();
        let id = Uuid::new_v4();
        let (mut client, mut server) = tokio::io::duplex(8);
        let probe = probes.run(id, async move {
            client.write_all(b"1").await.unwrap();
            let _ = client.read_u8().await;
            Ok(())
        });
        let cancel = async {
            assert_eq!(server.read_u8().await.unwrap(), b'1');
            probes.cancel(Uuid::new_v4());
            probes.cancel(id);
            assert_eq!(server.read(&mut [0]).await.unwrap(), 0);
        };
        let (result, ()) = tokio::join!(probe, cancel);
        assert_eq!(result.unwrap_err(), CANCELLED);
        assert!(probes.0.lock().unwrap().running.is_empty());
    }

    #[tokio::test]
    async fn cancellation_before_dispatch_never_starts_the_probe() {
        let probes = ProbeCancellation::default();
        let id = Uuid::new_v4();
        probes.cancel(id);
        let result: Result<(), String> = probes
            .run(id, async { panic!("cancelled probe started") })
            .await;
        assert_eq!(result.unwrap_err(), CANCELLED);
    }
}
