//! Metadata and history effects of a finished query, after its result exists.
use super::{
    model::{QueryOutcome, QueryStatus, SessionSnapshot, Transaction},
    SessionSlot,
};
use std::sync::atomic::Ordering;
use tauri::{Emitter, Manager};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct CacheVerdict {
    /// Discard the profile's cached tree now.
    pub(super) invalidate: bool,
    /// A change is waiting on a transaction that has not ended. It replaces the
    /// session's previous flag, and settles the next time the session reports
    /// no open transaction.
    pub(super) pending: bool,
}

/// Objects are browsed over the metadata connection, which is a separate
/// session: a change made inside an open transaction stays invisible to it
/// until that transaction ends. The statement text cannot say when that
/// happens — `COMMIT` may arrive in a later submission, and `END` or a
/// `ROLLBACK` on a failed transaction end one just as well — so the server is
/// asked instead, in two ways. `committed` is a commit the server reported
/// while the submission ran, and the session state is what it was left in.
/// Both are needed: `COMMIT; BEGIN` leaves a transaction open again, so the
/// end state alone would hide the commit that happened in between.
pub(super) fn cache_verdict(
    may_change_schema: bool,
    status: QueryStatus,
    session: &SessionSnapshot,
    committed: bool,
    pending: bool,
) -> CacheVerdict {
    // A later failure cannot undo an explicit COMMIT earlier in the same
    // submission. Conservatively retain any schema change around that commit.
    let changed = may_change_schema
        && (committed || matches!(status, QueryStatus::Completed | QueryStatus::Truncated)
            // ClickHouse scripts are not atomic: an earlier DDL can persist
            // even when a later statement fails or the script is stopped.
            || session.engine == crate::connections::model::Engine::ClickHouse);
    // A lost session takes its transaction with it, so nothing stays open on
    // it. ClickHouse never reports a transaction, and so always settles at once.
    let open = session.transaction != Transaction::None && session.connected;
    // A statement the server refused is not proof that the submission's change
    // is gone. An error does not undo what ran before it, it only poisons the
    // transaction, and `ROLLBACK TO SAVEPOINT` recovers that transaction to a
    // point the change is still in — which the next `COMMIT` then persists.
    // So a change refused with a transaction left open is owed rather than
    // dropped; it is invisible to the metadata connection until that
    // transaction ends, so nothing is discarded now.
    let rescuable = may_change_schema && open && !changed;
    // The change this submission owed is no longer owed once the transaction
    // holding it ended, either by committing or by leaving nothing open.
    let settled = pending && (committed || !open);
    CacheVerdict {
        // A transaction that ended by rolling back discarded its change, and a
        // lost session never committed one, but neither is worth telling apart
        // here: reloading once beats serving a tree that is missing a table.
        invalidate: changed || settled,
        // A change made in this submission is owed whenever a transaction is
        // still open, even next to a commit: nothing here says whether it came
        // before that commit or after it.
        pending: open && (changed || rescuable || (pending && !committed)),
    }
}

/// Preserve the order: settle metadata visibility, then record history.
pub(super) async fn complete_query<R: tauri::Runtime>(
    host: &tauri::AppHandle<R>,
    session: &SessionSlot,
    profile: &str,
    submitted: Option<crate::history::RecordedSql>,
    started_at_ms: u64,
    may_change_schema: bool,
    outcome: &QueryOutcome,
) {
    let verdict = cache_verdict(
        may_change_schema,
        outcome.status,
        &outcome.session,
        outcome.committed,
        session.uncommitted_schema_change.load(Ordering::SeqCst),
    );
    session
        .uncommitted_schema_change
        .store(verdict.pending, Ordering::SeqCst);
    if verdict.invalidate {
        let _ = host
            .state::<crate::metadata::MetadataManager>()
            .inner()
            .clone()
            .invalidate(host, profile)
            .await;
        // Even a failed SQLite discard retires old reads and bypasses the
        // cache. The in-memory browser must retire its copy as well.
        let _ = host.emit("metadata-invalidated", &profile);
    }
    let Some(submitted) = submitted else { return };
    // History is written after the result exists and its failure is dropped
    // here on purpose: losing an entry is not losing a query result. An
    // unusable store is reported when the user opens their history.
    // The database comes from the session, which an edit to the profile does
    // not move; only the history switch is read from the profile, and it is
    // read at record time on purpose.
    let database = session.database.lock().unwrap().clone();
    let target_key = database.as_ref().and_then(|database| {
        session.target.lock().unwrap().clone().map(|mut draft| {
            draft.database = database.clone();
            draft.target_key()
        })
    });
    let _ = crate::history::record(
        host,
        profile,
        submitted,
        started_at_ms,
        outcome,
        database,
        target_key,
    )
    .await;
}
