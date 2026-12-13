mod cache;
pub(crate) mod clickhouse;
mod ddl;
pub mod diagnostics;
pub(crate) mod model;
pub mod monitor;
#[cfg(test)]
mod monitor_tests;
pub(crate) mod objects;
mod postgres;
mod redshift;
pub mod relation;
pub(crate) mod structure;
#[cfg(test)]
mod wiring_tests;

pub use ddl::touches_schema;

use crate::connections::{
    model::{ConnectionDraft, Engine},
    ConnectionsState,
};
use model::{MetadataChildren, MetadataSearchResult};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::Mutex as AsyncMutex;

/// Browsing must not consume production connections the way an editor session
/// would, so the whole application shares a small pool that also expires. This
/// counts profiles: a PostgreSQL profile browsing several databases holds one
/// connection per database, bounded by `postgres::MAX_OPEN_DATABASES`.
pub const MAX_CONNECTIONS: usize = 8;
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// Expiry that only ran when the next expansion arrived kept a connection open
/// for as long as nobody browsed, which for a closed panel is until the
/// application exits. A timer looks instead, so a connection outlives its idle
/// window by less than this rather than indefinitely.
pub const SWEEP_INTERVAL: Duration = Duration::from_secs(30);

enum Catalog {
    Postgres(Box<postgres::PostgresCatalog>),
    ClickHouse(Box<clickhouse::ClickHouseCatalog>),
}

impl Catalog {
    fn fingerprint(&self) -> String {
        match self {
            Self::Postgres(catalog) => cache::fingerprint(&catalog.draft),
            Self::ClickHouse(catalog) => cache::fingerprint(catalog.draft()),
        }
    }
}

struct CatalogSlot {
    // Holding this across an operation is what limits a profile to one
    // in-flight catalog read; a second request waits rather than opening a
    // second connection.
    catalog: Arc<AsyncMutex<Option<Catalog>>>,
    last_used: Mutex<Instant>,
    // A caller holds a lease from the moment it reserves the slot until its
    // read returns. Without it, a slot could be evicted after it was handed out
    // but before it connected, and the pool bound would be exceeded.
    leases: AtomicUsize,
    search_revision: tokio::sync::watch::Sender<u64>,
}

impl CatalogSlot {
    // The manager passes its own clock so expiry is decided against one
    // consistent instant rather than two readings microseconds apart.
    fn new(now: Instant) -> Self {
        Self {
            catalog: Arc::new(AsyncMutex::new(None)),
            last_used: Mutex::new(now),
            leases: AtomicUsize::new(0),
            search_revision: tokio::sync::watch::channel(0).0,
        }
    }
    fn idle_since(&self) -> Instant {
        *self.last_used.lock().unwrap()
    }
    fn busy(&self) -> bool {
        self.leases.load(Ordering::SeqCst) > 0 || self.catalog.try_lock().is_err()
    }
    async fn search_lock(&self) -> Option<tokio::sync::OwnedMutexGuard<Option<Catalog>>> {
        let mut revision = self.search_revision.subscribe();
        let mut wanted = 0;
        self.search_revision.send_modify(|value| {
            *value = value.wrapping_add(1);
            wanted = *value;
        });
        if *revision.borrow_and_update() != wanted {
            return None;
        }
        // Only queued work is superseded. Dropping a running catalog query
        // would leave its transport in an unverified state.
        tokio::select! {
            biased;
            _ = revision.changed() => None,
            guard = self.catalog.clone().lock_owned() => Some(guard),
        }
    }
}

/// Keeps a slot reserved for one caller. Dropping it makes the slot eligible
/// for expiry again.
struct SlotLease(Arc<CatalogSlot>);
impl Drop for SlotLease {
    fn drop(&mut self) {
        self.0.leases.fetch_sub(1, Ordering::SeqCst);
    }
}
impl std::ops::Deref for SlotLease {
    type Target = CatalogSlot;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// How many times a profile's cached tree has been retired. A read carries the
/// generation it began under, and a write is only kept while that generation
/// still stands.
type Generations = Arc<Mutex<HashMap<String, u64>>>;
type Requests = Arc<Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>>;

const DISCONNECTED: &str = "The metadata connection was disconnected.";

tokio::task_local! {
    static REQUEST_EPOCH: tokio::sync::watch::Receiver<bool>;
}

/// Serialize only a shared resource reservation with retirement of its
/// metadata epoch. Editor connections have no metadata epoch.
pub(crate) fn with_active_request<T>(reserve: impl FnOnce() -> T) -> Result<T, String> {
    let epoch = REQUEST_EPOCH.try_with(Clone::clone).ok();
    let active = epoch.as_ref().map(|epoch| epoch.borrow());
    if active.as_ref().is_some_and(|active| **active) {
        return Err(DISCONNECTED.into());
    }
    Ok(reserve())
}

#[derive(Default, Clone)]
pub struct MetadataManager {
    slots: Arc<Mutex<HashMap<String, Arc<CatalogSlot>>>>,
    // SQLite work is serialized on a blocking worker, matching how connection
    // profiles are stored.
    cache: Arc<Mutex<Option<cache::MetadataCache>>>,
    // A discard that could not be written must not leave a stale tree being
    // served. Until it succeeds, the profile does not read from the cache.
    unflushed: Arc<Mutex<HashSet<String>>>,
    // Entries are never removed: a profile whose counter went back to zero
    // would let a read from before its last discard look current again.
    generations: Generations,
    requests: Requests,
}

fn generation(counters: &Generations, profile: &str) -> u64 {
    counters.lock().unwrap().get(profile).copied().unwrap_or(0)
}

/// Retire every read of this profile that is already in flight.
fn retire(counters: &Generations, profile: &str) {
    let mut counters = counters.lock().unwrap();
    let counter = counters.entry(profile.to_string()).or_insert(0);
    *counter = counter.wrapping_add(1);
}

/// Whether a read that began at `began` still describes the current tree.
fn still_current(counters: &Generations, profile: &str, began: u64) -> bool {
    generation(counters, profile) == began
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Take out connections idle for longer than the timeout. They are collected
/// rather than dropped here: a connection must never close while the registry
/// lock is held.
fn retire_idle(
    slots: &mut HashMap<String, Arc<CatalogSlot>>,
    now: Instant,
    retired: &mut Vec<Arc<CatalogSlot>>,
) {
    slots.retain(|_, slot| {
        let expired =
            now.saturating_duration_since(slot.idle_since()) >= IDLE_TIMEOUT && !slot.busy();
        if expired {
            retired.push(slot.clone());
        }
        !expired
    });
}

type DraftCheck<'a> = dyn Fn(&ConnectionDraft) -> Result<(), String> + Sync + 'a;

impl MetadataManager {
    /// Reserve the profile's slot, expiring idle connections first. Dropped
    /// slots are released after the map lock so a connection never closes while
    /// the registry is held.
    fn slot(&self, profile: &str, now: Instant) -> Result<SlotLease, String> {
        crate::connections::model::validate_id(profile)?;
        let mut retired = Vec::new();
        let slot = with_active_request(|| {
            let mut slots = self.slots.lock().unwrap();
            retire_idle(&mut slots, now, &mut retired);
            let reserved = if let Some(slot) = slots.get(profile) {
                slot.clone()
            } else {
                if slots.len() >= MAX_CONNECTIONS {
                    let oldest = slots
                        .iter()
                        .filter(|(_, slot)| !slot.busy())
                        .min_by_key(|(_, slot)| slot.idle_since())
                        .map(|(id, _)| id.clone())
                        .ok_or("Too many connections are reading object metadata. Try again in a moment.")?;
                    if let Some(slot) = slots.remove(&oldest) {
                        retired.push(slot);
                    }
                }
                let slot = Arc::new(CatalogSlot::new(now));
                slots.insert(profile.to_string(), slot.clone());
                slot
            };
            reserved.leases.fetch_add(1, Ordering::SeqCst);
            Ok::<_, String>(reserved)
        })??;
        drop(retired);
        Ok(SlotLease(slot))
    }

    async fn open<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        profile: &str,
        catalog: &mut Option<Catalog>,
    ) -> Result<(), String> {
        self.open_matching(app, profile, catalog, None).await
    }

    async fn open_matching<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        profile: &str,
        catalog: &mut Option<Catalog>,
        check: Option<&DraftCheck<'_>>,
    ) -> Result<(), String> {
        let validate = |draft: &ConnectionDraft| check.map_or(Ok(()), |check| check(draft));
        let connections = app.state::<ConnectionsState>();
        if catalog.is_some() || check.is_some() {
            let current =
                crate::connections::profile_target(app.clone(), &connections, profile.to_string())
                    .await?;
            validate(&current)?;
            if catalog
                .as_ref()
                .is_some_and(|existing| existing.fingerprint() == cache::fingerprint(&current))
            {
                return Ok(());
            }
            *catalog = None;
        }
        let (draft, password, request) =
            crate::connections::session_credentials(app.clone(), &connections, profile.to_string())
                .await?;
        validate(&draft)?;
        let opening = async {
            let tunnel = match &request {
                Some(request) => Some(request.open().await?),
                None => None,
            };
            Ok::<_, String>(match draft.engine {
                Engine::PostgreSql | Engine::Redshift => Catalog::Postgres(Box::new(
                    postgres::PostgresCatalog::connect_with_tunnel(&draft, &password, tunnel)
                        .await?,
                )),
                Engine::ClickHouse => Catalog::ClickHouse(Box::new(
                    clickhouse::ClickHouseCatalog::connect_with_tunnel(&draft, &password, tunnel)
                        .await?,
                )),
            })
        };
        *catalog = Some(
            tokio::time::timeout(Duration::from_secs(draft.connect_timeout_seconds), opening)
                .await
                .map_err(|_| "Connecting to read object metadata timed out.")??,
        );
        Ok(())
    }

    // Poll through the existing slot so monitor activity shares its connection
    // budget and follows the same profile invalidation and idle expiry rules.
    async fn poll_catalog<R: tauri::Runtime, T>(
        &self,
        app: &tauri::AppHandle<R>,
        profile: &str,
        target: &str,
        changed_message: &str,
        validate_engine: impl Fn(&Engine) -> Result<(), String> + Sync,
        read: impl for<'a> FnOnce(
            &'a mut Catalog,
        ) -> futures_util::future::BoxFuture<'a, Result<T, String>>,
    ) -> Result<T, String> {
        self.until_disconnected(profile, async {
            let slot = self.slot(profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            let validate = |draft: &ConnectionDraft| {
                if draft.target_key() != target {
                    return Err(changed_message.into());
                }
                validate_engine(&draft.engine)
            };
            self.open_matching(app, profile, &mut guard, Some(&validate))
                .await?;
            let result = read(
                guard
                    .as_mut()
                    .ok_or("The metadata connection is unavailable.")?,
            )
            .await;
            self.settle(&slot, &mut guard, result)
        })
        .await
    }

    async fn until_disconnected<T>(
        &self,
        profile: &str,
        operation: impl std::future::Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        crate::connections::model::validate_id(profile)?;
        let mut cancelled = {
            let mut requests = self.requests.lock().unwrap();
            requests
                .entry(profile.to_string())
                .or_insert_with(|| tokio::sync::watch::channel(false).0)
                .subscribe()
        };
        let operation = REQUEST_EPOCH.scope(cancelled.clone(), operation);
        let result = tokio::select! {
            biased;
            _ = cancelled.changed() => return Err(DISCONNECTED.into()),
            result = operation => result,
        };
        // Disconnect can run after select has polled cancellation but before
        // the operation finishes its current poll.
        if *cancelled.borrow() {
            return Err(DISCONNECTED.into());
        }
        result
    }

    pub async fn children<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        parent: Option<String>,
        refresh: bool,
    ) -> Result<MetadataChildren, String> {
        self.until_disconnected(
            &profile,
            self.children_inner(app, profile.clone(), parent, refresh),
        )
        .await
    }

    async fn children_inner<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        parent: Option<String>,
        refresh: bool,
    ) -> Result<MetadataChildren, String> {
        crate::connections::model::validate_id(&profile)?;
        // Reading the target needs no secret, so a cache hit never reaches the
        // Keychain or the network.
        let connections = app.state::<ConnectionsState>();
        let draft =
            crate::connections::profile_target(app.clone(), &connections, profile.clone()).await?;
        // The engine decides what a database holds, so the parent is resolved
        // against the profile rather than on its shape alone.
        let expansion = model::expansion(&draft.engine, parent.as_deref())?;
        let fingerprint = cache::fingerprint(&draft);
        let cached = self
            .cache_ready(
                &app,
                &profile,
                &fingerprint,
                (!refresh).then(|| expansion.clone()),
            )
            .await;
        let warning = cached.is_none().then(|| {
            "The metadata cache is unavailable, so objects are loaded from the server.".to_string()
        });

        let (reading, scope) = cached.unzip();
        if let Some(scope) = scope.flatten() {
            return Ok(MetadataChildren {
                nodes: scope.nodes,
                truncated: scope.truncated,
                source: model::MetadataSource::Cache,
                loaded_at_ms: scope.loaded_at_ms,
                warning: None,
            });
        }

        let slot = self.slot(&profile, Instant::now())?;
        let mut guard = slot.catalog.clone().lock_owned().await;
        self.open(&app, &profile, &mut guard).await?;
        // Mutable: PostgreSQL opens a connection per database it is asked for,
        // because one connection cannot read another database's catalog.
        let loaded = match guard.as_mut() {
            Some(Catalog::Postgres(catalog)) => catalog.children_with_groups(&expansion).await,
            Some(Catalog::ClickHouse(catalog)) => catalog.children_with_groups(&expansion).await,
            None => Err("The metadata connection is unavailable.".into()),
        };
        let (nodes, truncated) = self.settle(&slot, &mut guard, loaded)?;
        drop(guard);

        let loaded_at_ms = now_ms();
        if let Some(began) = reading {
            let owned = profile.clone();
            let wanted = expansion.clone();
            let stored = nodes.clone();
            let target = fingerprint.clone();
            let counters = self.generations.clone();
            // A cache write that fails costs a reload, never a wrong answer.
            let _ = self
                .with_cache(&app, move |cache| {
                    // A refresh, a DDL statement or an edited target while this
                    // read was in flight has already retired it. Both checks run
                    // under the cache gate, so a discard is either seen here or
                    // has yet to take the gate and will clear what this writes.
                    if !still_current(&counters, &owned, began) {
                        return Ok(false);
                    }
                    cache.store(&owned, &wanted, &stored, truncated, loaded_at_ms, &target)
                })
                .await;
        }
        Ok(MetadataChildren {
            nodes,
            truncated,
            source: model::MetadataSource::Server,
            loaded_at_ms,
            warning,
        })
    }

    /// `databases` are the ones open in the tree, which PostgreSQL searches
    /// one by one; ClickHouse reaches every database on one connection and
    /// ignores them. `objects_only` leaves columns out.
    pub async fn search<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        term: String,
        databases: Vec<String>,
        objects_only: bool,
        relations_only: bool,
    ) -> Result<MetadataSearchResult, String> {
        self.until_disconnected(
            &profile,
            self.search_inner(
                app,
                profile.clone(),
                term,
                databases,
                objects_only,
                relations_only,
            ),
        )
        .await
    }

    async fn search_inner<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        term: String,
        databases: Vec<String>,
        objects_only: bool,
        relations_only: bool,
    ) -> Result<MetadataSearchResult, String> {
        let term = model::search_term(&term)?;
        let slot = self.slot(&profile, Instant::now())?;
        let Some(mut guard) = slot.search_lock().await else {
            return Ok(MetadataSearchResult {
                hits: vec![],
                truncated: false,
                scope: Vec::new(),
                failures: Vec::new(),
            });
        };
        self.open(&app, &profile, &mut guard).await?;
        let found = match guard.as_mut() {
            Some(Catalog::Postgres(catalog)) => {
                catalog
                    .search(&term, &databases, objects_only, relations_only)
                    .await
            }
            Some(Catalog::ClickHouse(catalog)) => {
                catalog.search(&term, objects_only, relations_only).await
            }
            None => Err("The metadata connection is unavailable.".into()),
        };
        self.settle(&slot, &mut guard, found)
    }

    /// The definition of one table or view, read from the server each time:
    /// it is asked for rarely, and a cached one would outlive an `ALTER`.
    pub async fn ddl<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        node: String,
    ) -> Result<String, String> {
        self.until_disconnected(&profile, async {
            let id = model::NodeId::parse(&node)?;
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            self.open(&app, &profile, &mut guard).await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) => catalog.ddl(&id).await,
                Some(Catalog::ClickHouse(catalog)) => catalog.ddl(&id).await,
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }

    /// The definition of one node, with the database whose console should
    /// open it. Read-only profiles may read definitions.
    pub async fn object_definition<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        node: String,
    ) -> Result<objects::ObjectSql, String> {
        self.until_disconnected(&profile, async {
            let id = model::NodeId::parse(&node)?;
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            self.open(&app, &profile, &mut guard).await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) => catalog.object_definition(&id).await,
                Some(Catalog::ClickHouse(catalog)) => catalog.object_definition(&id).await,
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }

    /// A Create, Edit or Drop script. The profile and its read-only setting
    /// are checked before any connection is leased, and a Create never needs
    /// one: a starter is text. Nothing here executes the script.
    pub async fn object_sql<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        node: String,
        action: objects::ObjectAction,
        create_kind: Option<model::MetadataKind>,
    ) -> Result<objects::ObjectSql, String> {
        crate::connections::model::validate_id(&profile)?;
        let id = model::NodeId::parse(&node)?;
        if action != objects::ObjectAction::Create && create_kind.is_some() {
            return Err("Only a Create request chooses what to create.".into());
        }
        self.until_disconnected(&profile, async {
            let connections = app.state::<ConnectionsState>();
            let draft =
                crate::connections::profile_target(app.clone(), &connections, profile.clone()).await?;
            if draft.read_only {
                return Err(
                    "This connection is read-only, so SonicDB will not prepare scripts that change objects."
                        .into(),
                );
            }
            if action == objects::ObjectAction::Create {
                return objects::create_sql(&draft.engine, &id, create_kind, &draft.database);
            }
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            self.open(&app, &profile, &mut guard).await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) => {
                    catalog.object_sql(&id, action, create_kind).await
                }
                Some(Catalog::ClickHouse(catalog)) => {
                    catalog.object_sql(&id, action, create_kind).await
                }
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }

    /// Read the role's effective schema resolution order in this database.
    pub async fn search_path<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        database: String,
    ) -> Result<Vec<String>, String> {
        self.until_disconnected(&profile, async {
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            self.open(&app, &profile, &mut guard).await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) => catalog.search_path(&database).await,
                Some(Catalog::ClickHouse(_)) => Ok(vec![database]),
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }

    /// Read a relation's columns and keys uncached for editing and navigation.
    /// One table's structure for the designer, read uncached. A node that is
    /// not a table is refused before a connection is leased. Read-only
    /// profiles may read it, as they may read DDL.
    pub async fn table_structure<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        node: String,
    ) -> Result<structure::TableStructure, String> {
        crate::connections::model::validate_id(&profile)?;
        let id = model::NodeId::parse(&node)?;
        if !matches!(id, model::NodeId::Relation { .. }) {
            return Err("Only a table can be opened in the table designer.".into());
        }
        self.until_disconnected(&profile, async {
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            self.open(&app, &profile, &mut guard).await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) => catalog.table_structure(&id).await,
                Some(Catalog::ClickHouse(catalog)) => catalog.table_structure(&id).await,
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }

    /// Type names the server offers, for the designer's suggestions.
    pub async fn column_types<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        database: String,
    ) -> Result<Vec<String>, String> {
        crate::connections::model::validate_id(&profile)?;
        self.until_disconnected(&profile, async {
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            self.open(&app, &profile, &mut guard).await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) => catalog.column_types(&database).await,
                Some(Catalog::ClickHouse(catalog)) => catalog.column_types().await,
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }

    pub async fn enum_labels<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        node: String,
        column: String,
    ) -> Result<Vec<String>, String> {
        crate::connections::model::validate_id(&profile)?;
        model::identifier(&column)?;
        let id = model::NodeId::parse(&node)?;
        self.until_disconnected(&profile, async {
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            let validate = |draft: &ConnectionDraft| {
                postgres::PostgresCatalog::validate_enum_target(&draft.engine, &id, &column)
            };
            self.open_matching(&app, &profile, &mut guard, Some(&validate))
                .await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) => catalog.enum_labels(&id, &column).await,
                Some(Catalog::ClickHouse(_)) => Err("Enum labels require PostgreSQL.".into()),
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }

    pub async fn relation<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        node: String,
        diagram: bool,
    ) -> Result<relation::RelationInfo, String> {
        self.until_disconnected(&profile, async {
            let id = model::NodeId::parse(&node)?;
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            self.open(&app, &profile, &mut guard).await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) if diagram => catalog.diagram_relation(&id).await,
                Some(Catalog::Postgres(catalog)) => catalog.relation(&id).await,
                Some(Catalog::ClickHouse(catalog)) => catalog.relation(&id).await,
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }

    /// Keep the connection only when the read succeeded. Telling a dead
    /// connection from a refused one would mean classifying error text, so a
    /// failure costs at most one reconnection instead.
    fn settle<T>(
        &self,
        slot: &SlotLease,
        guard: &mut Option<Catalog>,
        outcome: Result<T, String>,
    ) -> Result<T, String> {
        match outcome {
            Ok(value) => {
                *slot.last_used.lock().unwrap() = Instant::now();
                Ok(value)
            }
            Err(error) => {
                *guard = None;
                Err(error)
            }
        }
    }

    async fn with_cache<R: tauri::Runtime, T: Send + 'static>(
        &self,
        app: &tauri::AppHandle<R>,
        action: impl FnOnce(&mut cache::MetadataCache) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let cache = self.cache.clone();
        let app = app.clone();
        let epoch = REQUEST_EPOCH.try_with(Clone::clone).ok();
        tauri::async_runtime::spawn_blocking(move || {
            let mut guard = cache
                .lock()
                .map_err(|_| "The metadata cache is unavailable.")?;
            if epoch.is_some_and(|epoch| *epoch.borrow()) {
                return Err(DISCONNECTED.into());
            }
            let now = now_ms();
            if guard.is_none() {
                let directory = app
                    .path()
                    .app_data_dir()
                    .map_err(|_| "Application data directory is unavailable.")?
                    .join("metadata");
                *guard = Some(cache::MetadataCache::open(&directory, now)?);
            }
            let cache = guard.as_mut().unwrap();
            cache.sweep_if_due(now)?;
            action(cache)
        })
        .await
        .map_err(|_| "Could not complete the metadata cache operation.")?
    }

    /// Discard a profile's cached tree. Remembered and retried when the cache
    /// cannot be written, so a failure can never leave stale rows in service.
    pub async fn invalidate<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        profile: &str,
    ) -> Result<(), String> {
        self.unflushed.lock().unwrap().insert(profile.to_string());
        // Retired before the discard is attempted: a discard that never reaches
        // the cache must still stop a read in flight from writing its tree back.
        retire(&self.generations, profile);
        let owned = profile.to_string();
        let discarded = self
            .with_cache(app, move |cache| cache.discard(&owned))
            .await;
        if discarded.is_ok() {
            self.unflushed.lock().unwrap().remove(profile);
        }
        discarded
    }

    /// Bring the cache in line with the profile's current target, retrying any
    /// discard that failed earlier. Returns the generation this request may
    /// read and write against, or None when the cache must not be used for it.
    async fn cache_ready<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        profile: &str,
        target: &str,
        expansion: Option<model::Expansion>,
    ) -> Option<(u64, Option<cache::CachedScope>)> {
        let owed = self.unflushed.lock().unwrap().contains(profile);
        let owned = profile.to_string();
        let fingerprint = target.to_string();
        let counters = self.generations.clone();
        let aligned = self
            .with_cache(app, move |cache| {
                if owed {
                    cache.discard(&owned)?;
                }
                // Anything discarded here happens under the cache gate, so a
                // read that began against the old tree cannot slip its write in
                // between the discard and this counter.
                if cache.align(&owned, &fingerprint)? || owed {
                    retire(&counters, &owned);
                }
                let scope = expansion
                    .and_then(|wanted| cache.children(&owned, &wanted, now_ms()).ok().flatten());
                Ok((generation(&counters, &owned), scope))
            })
            .await;
        if aligned.is_ok() && owed {
            self.unflushed.lock().unwrap().remove(profile);
        }
        aligned.ok()
    }

    /// Close every connection idle for longer than the timeout, whether or not
    /// anything asked for a slot. Returns how many were closed.
    fn sweep(&self, now: Instant) -> usize {
        let mut retired = Vec::new();
        retire_idle(&mut self.slots.lock().unwrap(), now, &mut retired);
        let closed = retired.len();
        // Released only now that the registry lock is gone.
        drop(retired);
        closed
    }

    /// Run the sweep on a timer for as long as the application does. Nothing
    /// stops it: the manager lives in application state, and the task holds
    /// only the registry it sweeps.
    pub fn start_idle_sweeper(self) {
        tauri::async_runtime::spawn(self.sweeping(SWEEP_INTERVAL));
    }

    async fn sweeping(self, interval: Duration) {
        let mut ticker = tokio::time::interval(interval);
        // A machine that slept through several ticks needs one sweep, not a
        // burst of them.
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            self.sweep(Instant::now());
        }
    }

    /// Retire queued and running reads before releasing the catalog.
    pub fn forget(&self, profile: &str) {
        // A new epoch cannot register until the old slot is removed. A slot
        // reservation takes only its epoch and the slot registry in that order.
        let removed = {
            let mut requests = self.requests.lock().unwrap();
            if let Some(epoch) = requests.remove(profile) {
                epoch.send_replace(true);
            }
            retire(&self.generations, profile);
            self.slots.lock().unwrap().remove(profile)
        };
        drop(removed);
    }

    pub fn close_all(&self) {
        let removed = {
            let mut requests = self.requests.lock().unwrap();
            for (id, epoch) in requests.drain() {
                epoch.send_replace(true);
                retire(&self.generations, &id);
            }
            std::mem::take(&mut *self.slots.lock().unwrap())
        };
        drop(removed);
    }
}

use tauri::{Emitter, Manager};

/// Manual refresh already reloads the explorer. Retire editor hints without
/// asking the explorer to start a second refresh.
pub(crate) fn retire_completions<R: tauri::Runtime>(app: &tauri::AppHandle<R>, profile: &str) {
    let _ = app.emit("completion-invalidated", profile);
}

/// Every database the account can open, read exactly as the tree reads them,
/// on a connection of its own that closes with this call. The connection
/// form's picker offers these, so the choices it shows can never disagree with
/// the tree they narrow — and it runs against an unsaved draft, which is why
/// it is not the pooled path.
pub async fn list_databases(
    draft: &crate::connections::model::ConnectionDraft,
    password: &str,
    request: Option<crate::ssh::TunnelRequest>,
) -> Result<Vec<String>, String> {
    draft.validate_config()?;
    if draft.uses_redshift_data_api() {
        let mut client = crate::aws::data_api::Client::new(draft)?;
        return tokio::time::timeout(
            Duration::from_secs(draft.connect_timeout_seconds),
            client.databases(),
        )
        .await
        .map_err(|_| "Listing databases through Redshift Data API timed out.")?;
    }
    if draft.ssh.is_some() && request.is_none() {
        return Err("The SSH tunnel was not opened.".into());
    }
    let tunnel = match &request {
        Some(request) => Some(request.open().await?),
        None => None,
    };
    let (nodes, truncated) = match draft.engine {
        Engine::PostgreSql | Engine::Redshift => {
            let mut catalog =
                postgres::PostgresCatalog::connect_with_tunnel(draft, password, tunnel).await?;
            catalog.list_every_database();
            catalog.children(&model::Expansion::Databases).await?
        }
        Engine::ClickHouse => {
            let mut catalog =
                clickhouse::ClickHouseCatalog::connect_with_tunnel(draft, password, tunnel).await?;
            catalog.list_every_database();
            catalog.children(&model::Expansion::Databases).await?
        }
    };
    if truncated {
        return Err(format!(
            "The server has more than {} databases. Narrowing this list is not supported yet.",
            model::MAX_CHILDREN
        ));
    }
    // The root listing also carries object groups such as Roles. Only real
    // databases are choices, so a group label can never be offered as one.
    Ok(nodes
        .into_iter()
        .filter(|node| node.kind == model::MetadataKind::Database)
        .map(|node| node.name)
        .collect())
}

#[tauri::command]
pub async fn metadata_children<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    parent_id: Option<String>,
    refresh: bool,
) -> Result<MetadataChildren, String> {
    state
        .inner()
        .clone()
        .children(app, profile_id, parent_id, refresh)
        .await
}

/// Discard a profile's cached tree without dropping its connection.
#[tauri::command]
pub async fn metadata_refresh<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
) -> Result<(), String> {
    crate::connections::model::validate_id(&profile_id)?;
    let result = state.inner().clone().invalidate(&app, &profile_id).await;
    retire_completions(&app, &profile_id);
    result
}

#[tauri::command]
pub async fn metadata_search<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    term: String,
    databases: Option<Vec<String>>,
    objects_only: Option<bool>,
    relations_only: Option<bool>,
) -> Result<MetadataSearchResult, String> {
    state
        .inner()
        .clone()
        .search(
            app,
            profile_id,
            term,
            databases.unwrap_or_default(),
            objects_only.unwrap_or(false),
            relations_only.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn metadata_search_path<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    database: String,
) -> Result<Vec<String>, String> {
    crate::connections::model::validate_id(&profile_id)?;
    state
        .inner()
        .clone()
        .search_path(app, profile_id, database)
        .await
}

/// The `CREATE` statement of a table or view, for the tree's DDL item.
#[tauri::command]
pub async fn metadata_ddl<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    node_id: String,
) -> Result<String, String> {
    state.inner().clone().ddl(app, profile_id, node_id).await
}

/// A definition as SQL for a console, with the database that console belongs
/// to. It reads on read-only profiles too.
#[tauri::command]
pub async fn metadata_object_definition<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    node_id: String,
) -> Result<objects::ObjectSql, String> {
    state
        .inner()
        .clone()
        .object_definition(app, profile_id, node_id)
        .await
}

/// A Create, Edit or Drop script for one node. Preparing it never runs it.
#[tauri::command]
pub async fn metadata_object_sql<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    node_id: String,
    action: objects::ObjectAction,
    create_kind: Option<model::MetadataKind>,
) -> Result<objects::ObjectSql, String> {
    state
        .inner()
        .clone()
        .object_sql(app, profile_id, node_id, action, create_kind)
        .await
}

#[tauri::command]
pub async fn metadata_enum_labels<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    node_id: String,
    column: String,
) -> Result<Vec<String>, String> {
    state
        .inner()
        .clone()
        .enum_labels(app, profile_id, node_id, column)
        .await
}

#[tauri::command]
pub async fn metadata_relation<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    node_id: String,
    diagram: Option<bool>,
) -> Result<relation::RelationInfo, String> {
    state
        .inner()
        .clone()
        .relation(app, profile_id, node_id, diagram.unwrap_or_default())
        .await
}

#[tauri::command]
pub fn metadata_disconnect<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    ssh: tauri::State<'_, crate::ssh::SshManager>,
    profile_id: String,
) {
    state.forget(&profile_id);
    retire_completions(&app, &profile_id);
    // Disconnecting a profile releases its bastion session too; a connection
    // still holding one keeps it until it closes.
    ssh.forget(&profile_id);
    crate::ssm::forget(&profile_id);
    crate::kube::forget(&profile_id);
    crate::aws::forget(&profile_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn superseded_searches_leave_the_queue_before_the_active_read_finishes() {
        let slot = CatalogSlot::new(Instant::now());
        let active = slot.catalog.clone().lock_owned().await;
        let old = slot.search_lock();
        tokio::pin!(old);
        assert!(futures_util::poll!(&mut old).is_pending());
        let latest = slot.search_lock();
        tokio::pin!(latest);
        assert!(futures_util::poll!(&mut latest).is_pending());
        assert!(
            matches!(futures_util::poll!(&mut old), std::task::Poll::Ready(None)),
            "the obsolete search still waits behind the active query"
        );
        drop(active);
        assert!(latest.await.is_some());
    }

    #[tokio::test]
    async fn disconnect_retires_reads_before_they_reserve_a_catalog() {
        let manager = MetadataManager::default();
        let id = profile(1);
        let other = profile(2);
        let (ready, waiting) = tokio::sync::oneshot::channel::<()>();
        let read = manager.until_disconnected(&id, async {
            let _ = waiting.await;
            manager.slot(&id, Instant::now())?;
            Ok(())
        });
        let (ready_other, waiting_other) = tokio::sync::oneshot::channel::<()>();
        let other_read = manager.until_disconnected(&other, async {
            waiting_other.await.unwrap();
            manager.slot(&other, Instant::now())?;
            Ok(())
        });
        tokio::pin!(read);
        tokio::pin!(other_read);
        assert!(futures_util::poll!(&mut read).is_pending());
        assert!(futures_util::poll!(&mut other_read).is_pending());
        manager.forget(&id);
        ready.send(()).unwrap();
        assert!(read.await.is_err());
        assert!(manager.slots.lock().unwrap().is_empty());
        ready_other.send(()).unwrap();
        assert!(other_read.await.is_ok());
        assert!(manager
            .until_disconnected(&id, async {
                manager.slot(&id, Instant::now())?;
                Ok(())
            })
            .await
            .is_ok());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn disconnect_does_not_wait_for_an_active_poll_and_discards_its_reply() {
        let manager = MetadataManager::default();
        let id = profile(1);
        let (started, polling) = tokio::sync::oneshot::channel();
        let (release, resume) = std::sync::mpsc::channel();
        let read = tokio::spawn({
            let manager = manager.clone();
            let id = id.clone();
            async move {
                let reserve = manager.clone();
                let profile = id.clone();
                manager
                    .until_disconnected(&id, async move {
                        started.send(()).unwrap();
                        resume.recv_timeout(Duration::from_secs(5)).unwrap();
                        assert!(reserve.slot(&profile, Instant::now()).is_err());
                        let ssh = crate::ssh::SshManager::default();
                        let mut settings = crate::ssh::model::example();
                        settings.port = 0;
                        let error = ssh
                            .session(&profile, &settings, None, Duration::from_secs(1))
                            .await
                            .err();
                        assert_eq!(error.as_deref(), Some(DISCONNECTED));
                        Ok("stale")
                    })
                    .await
            }
        });
        polling.await.unwrap();
        let disconnect = tokio::task::spawn_blocking(move || manager.forget(&id));
        let disconnected = tokio::time::timeout(Duration::from_secs(1), disconnect).await;
        release.send(()).unwrap();
        disconnected
            .expect("disconnect waited for the metadata poll")
            .unwrap();
        let result = read.await.unwrap();
        assert!(result.is_err(), "a retired request returned {result:?}");
    }

    fn profile(index: usize) -> String {
        format!("00000000-0000-4000-8000-{index:012}")
    }

    #[test]
    fn only_well_formed_profiles_reserve_a_slot() {
        let manager = MetadataManager::default();
        for id in ["", "not-a-uuid", "../etc", &"9".repeat(64)] {
            assert!(manager.slot(id, Instant::now()).is_err(), "accepted {id:?}");
        }
        assert!(manager.slot(&profile(1), Instant::now()).is_ok());
        // The same profile reuses its slot rather than opening a second one.
        assert!(manager.slot(&profile(1), Instant::now()).is_ok());
        assert_eq!(manager.slots.lock().unwrap().len(), 1);
    }

    #[test]
    fn the_pool_stays_bounded_by_retiring_the_least_recently_used_profile() {
        let manager = MetadataManager::default();
        let start = Instant::now();
        for index in 0..MAX_CONNECTIONS {
            // Distinct timestamps make "least recently used" unambiguous.
            manager
                .slot(&profile(index), start + Duration::from_millis(index as u64))
                .unwrap();
            *manager.slots.lock().unwrap()[&profile(index)]
                .last_used
                .lock()
                .unwrap() = start + Duration::from_millis(index as u64);
        }
        assert_eq!(manager.slots.lock().unwrap().len(), MAX_CONNECTIONS);
        manager
            .slot(&profile(MAX_CONNECTIONS), start + Duration::from_millis(99))
            .unwrap();
        let slots = manager.slots.lock().unwrap();
        assert_eq!(slots.len(), MAX_CONNECTIONS);
        assert!(!slots.contains_key(&profile(0)));
        assert!(slots.contains_key(&profile(MAX_CONNECTIONS)));
    }

    #[test]
    fn idle_connections_expire_and_one_in_use_is_never_retired() {
        let manager = MetadataManager::default();
        let start = Instant::now();
        manager.slot(&profile(1), start).unwrap();
        let reading = manager.slot(&profile(2), start).unwrap();
        let held = reading.catalog.clone().try_lock_owned().unwrap();

        manager.slot(&profile(3), start + IDLE_TIMEOUT).unwrap();
        let slots = manager.slots.lock().unwrap();
        assert!(!slots.contains_key(&profile(1)), "idle slot survived");
        assert!(slots.contains_key(&profile(2)), "slot in use was retired");
        drop(slots);
        drop(held);
        drop(reading);

        // Once the reader is gone the slot expires like any other.
        manager.slot(&profile(4), start + IDLE_TIMEOUT).unwrap();
        assert!(!manager.slots.lock().unwrap().contains_key(&profile(2)));
    }

    #[test]
    fn a_reserved_slot_is_not_evicted_before_its_connection_exists() {
        let manager = MetadataManager::default();
        let start = Instant::now();
        // Reserved first, so it is also the oldest eviction candidate. Its
        // caller has not connected yet, which is exactly the window in which a
        // registry-only bound would hand the pool a ninth connection.
        let reserved = manager.slot(&profile(0), start).unwrap();
        for index in 1..MAX_CONNECTIONS {
            manager
                .slot(&profile(index), start + Duration::from_millis(index as u64))
                .unwrap();
        }
        manager
            .slot(
                &profile(MAX_CONNECTIONS),
                start + Duration::from_millis(500),
            )
            .unwrap();
        let slots = manager.slots.lock().unwrap();
        assert_eq!(slots.len(), MAX_CONNECTIONS);
        assert!(slots.contains_key(&profile(0)), "reserved slot was evicted");
        assert!(!slots.contains_key(&profile(1)), "wrong slot was evicted");
        drop(slots);
        drop(reserved);
    }

    #[test]
    fn a_fully_reserved_pool_refuses_a_new_profile_instead_of_growing() {
        let manager = MetadataManager::default();
        let start = Instant::now();
        let held: Vec<_> = (0..MAX_CONNECTIONS)
            .map(|index| manager.slot(&profile(index), start).unwrap())
            .collect();
        assert!(manager.slot(&profile(MAX_CONNECTIONS), start).is_err());
        drop(held);
        assert!(manager.slot(&profile(MAX_CONNECTIONS), start).is_ok());
    }

    #[test]
    fn a_read_that_began_before_a_discard_stops_being_current() {
        let manager = MetadataManager::default();
        let counters = &manager.generations;
        let began = generation(counters, &profile(1));
        assert!(still_current(counters, &profile(1), began));

        // A refresh, a DDL statement or a changed target retires the reads that
        // are already in flight, so none of them writes its tree back.
        retire(counters, &profile(1));
        assert!(!still_current(counters, &profile(1), began));

        // Retiring one profile leaves another profile's reads alone.
        let began = generation(counters, &profile(1));
        let other = generation(counters, &profile(2));
        retire(counters, &profile(2));
        assert!(still_current(counters, &profile(1), began));
        assert!(!still_current(counters, &profile(2), other));

        // Dropping the connection must not reset the counter: a read from
        // before the last discard would look current again.
        manager.forget(&profile(1));
        manager.close_all();
        assert!(generation(counters, &profile(1)) > began);
    }

    #[test]
    fn idle_connections_close_on_the_timer_without_another_request() {
        let manager = MetadataManager::default();
        let start = Instant::now();
        manager.slot(&profile(1), start).unwrap();
        let reading = manager.slot(&profile(2), start).unwrap();
        let held = reading.catalog.clone().try_lock_owned().unwrap();

        // Nobody reserves a slot again from here on, which is the case the
        // request path could not reach: the panel is closed and the connection
        // would otherwise stay open until the application exits.
        assert_eq!(
            manager.sweep(start + IDLE_TIMEOUT - Duration::from_millis(1)),
            0,
            "a connection closed before its window elapsed"
        );
        assert_eq!(manager.slots.lock().unwrap().len(), 2);

        assert_eq!(manager.sweep(start + IDLE_TIMEOUT), 1);
        let slots = manager.slots.lock().unwrap();
        assert!(
            !slots.contains_key(&profile(1)),
            "an idle connection outlived its window"
        );
        assert!(
            slots.contains_key(&profile(2)),
            "a connection in use was closed"
        );
        drop(slots);

        // Once its reader is gone the busy slot expires on a later tick.
        drop(held);
        drop(reading);
        assert_eq!(manager.sweep(start + IDLE_TIMEOUT), 1);
        assert!(manager.slots.lock().unwrap().is_empty());
        assert_eq!(manager.sweep(start + IDLE_TIMEOUT), 0);
    }

    #[test]
    fn forgetting_and_closing_release_every_slot() {
        let manager = MetadataManager::default();
        manager.slot(&profile(1), Instant::now()).unwrap();
        manager.slot(&profile(2), Instant::now()).unwrap();
        manager.forget(&profile(1));
        assert_eq!(manager.slots.lock().unwrap().len(), 1);
        manager.close_all();
        assert!(manager.slots.lock().unwrap().is_empty());
    }
}

/// One table's structure for the table designer, read fresh.
#[tauri::command]
pub async fn metadata_table_structure<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    node_id: String,
) -> Result<structure::TableStructure, String> {
    state
        .inner()
        .clone()
        .table_structure(app, profile_id, node_id)
        .await
}

/// Type names for the table designer's suggestions.
#[tauri::command]
pub async fn metadata_column_types<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    database: String,
) -> Result<Vec<String>, String> {
    state
        .inner()
        .clone()
        .column_types(app, profile_id, database)
        .await
}
