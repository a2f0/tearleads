//! Durable Loro crash-window tracking, orphan-window claiming, and single-update
//! isolation for document sync pulls and raw history verification
//! (`formal/tla/document-sync/VoidUpdateProgress.tla`, `#3194`).

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::document_runtime::{
    DocumentLoroWindow, LoroWindowKind as RepoWindowKind, delete_own_loro_window,
    get_loro_isolation, has_open_loro_window_for_lifetime, list_foreign_loro_windows,
    mark_loro_windows_not_counting, set_loro_isolation, write_loro_window,
};
use tearleads_client::repos::verdicts::{LoroRuntimeAttemptInput, record_loro_runtime_attempt};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_client::subsystems::loro::{
    LoroIsolation, LoroWindowKind as JudgeWindowKind, OrphanClaimContext, OrphanVerdict,
    OrphanWindow, judge_orphan_window, transition_loro_isolation,
};

use crate::sync::SyncError;
pub(in crate::sync) use crate::sync::documents::document_loro_lifetime::{
    LoroLifetimeState, OwnedLoroWindowScope,
};
pub use crate::sync::documents::document_loro_lifetime::{
    LoroLifetimeStatus, LoroReadWindowScope, LoroWindowPolicy,
};
use crate::sync::documents::document_sync_wire::DocumentPullFrontier;
use crate::sync::ids::DocumentId;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;

/// Borrowed document identity scope for Loro isolation and crash-window helpers.
#[derive(Clone, Copy)]
pub(in crate::sync) struct LoroDocScope<'a> {
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) document_id: DocumentId<'a>,
}

impl<'a> LoroDocScope<'a> {
    #[inline]
    pub(in crate::sync) const fn new(
        app_kind: &'a str,
        local_id: &'a str,
        document_id: DocumentId<'a>,
    ) -> Self {
        Self {
            app_kind,
            local_id,
            document_id,
        }
    }
}

const LORO_CRASH_ATTEMPT_MESSAGE: &str = "Loro process terminated while reading update";

/// Default per-sync pull page ceiling (`MAX_PULL_PAGES_PER_SYNC`).
pub(in crate::sync) const MAX_PULL_PAGES_PER_SYNC: u32 = 64;
/// Single-update isolating sync page ceiling (`64 * 64 = 4,096` updates,
/// matching the normal 64-page x 64-update sync budget).
pub(in crate::sync) const MAX_ISOLATING_PULL_PAGES_PER_SYNC: u32 = MAX_PULL_PAGES_PER_SYNC * 64;

/// Returns the per-sync pull page cap for a normal or isolating pull.
#[must_use]
pub(in crate::sync) const fn max_pull_pages_for(is_isolating: bool) -> u32 {
    if is_isolating {
        MAX_ISOLATING_PULL_PAGES_PER_SYNC
    } else {
        MAX_PULL_PAGES_PER_SYNC
    }
}

/// Summary of ended-lifetime windows claimed for one `(app_kind, local_id)` scope.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClaimedOrphanSummary {
    /// Single-update orphans charged as `loro_runtime` attempts (`(update_id, next_attempts)`).
    pub counted_attempts: Vec<(String, i64)>,
    /// Number of foreign windows whose updates were added to `document_loro_isolation`.
    pub isolated_windows: usize,
    /// Number of foreign windows discarded (history, hidden, mismatched judge/doc, or empty).
    pub discarded_windows: usize,
}

fn encode_update_id_list(ids: &[String]) -> String {
    serde_json::to_string(ids).unwrap_or_else(|_| "[]".to_owned())
}

fn parse_update_id_list(raw: &str) -> Vec<String> {
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(s) = item.as_str().filter(|v| !v.is_empty()) else {
            return Vec::new();
        };
        out.push(s.to_owned());
    }
    out
}

fn to_judge_kind(kind: RepoWindowKind) -> JudgeWindowKind {
    match kind {
        RepoWindowKind::Read => JudgeWindowKind::Read,
        RepoWindowKind::History => JudgeWindowKind::History,
    }
}

fn load_loro_isolation<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<LoroIsolation, RepoError> {
    let Some(row) = get_loro_isolation(storage, app_kind, local_id)? else {
        return Ok(LoroIsolation::Free);
    };
    let suspects = parse_update_id_list(&row.suspects);
    if suspects.is_empty() {
        Ok(LoroIsolation::Free)
    } else {
        Ok(LoroIsolation::Isolating {
            document_id: row.document_id,
            suspects,
        })
    }
}

fn save_loro_isolation<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    state: &LoroIsolation,
) -> Result<(), RepoError> {
    match state {
        LoroIsolation::Free => set_loro_isolation(storage, app_kind, local_id, None),
        LoroIsolation::Isolating {
            document_id,
            suspects,
        } => {
            if suspects.is_empty() {
                set_loro_isolation(storage, app_kind, local_id, None)
            } else {
                let encoded = encode_update_id_list(suspects);
                set_loro_isolation(storage, app_kind, local_id, Some((document_id, &encoded)))
            }
        }
    }
}

/// Parameters for claiming orphaned `document_loro_windows` rows belonging to
/// ended lifetimes (`lifetime_id != own_lifetime_id`).
pub(in crate::sync) struct ClaimForeignLoroWindowsInput<'a> {
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) document_id: &'a str,
    pub(in crate::sync) own_lifetime_id: &'a str,
    pub(in crate::sync) judge: &'a str,
    pub(in crate::sync) now_iso: &'a str,
    pub(in crate::sync) policy: LoroWindowPolicy,
}

/// Atomically claims all orphaned `document_loro_windows` rows for
/// `(app_kind, local_id)` belonging to ended lifetimes (`lifetime_id != own_lifetime_id`).
///
/// Under [`LoroWindowPolicy::Disabled`] this is a no-op. Under
/// [`LoroWindowPolicy::IsolateOnly`], foreign rows are never charged as
/// `loro_runtime` attempts even if their persisted `counts` flag was `true`
/// (failing closed so hidden kills followed by a cold-start or fallback
/// `IsolateOnly` session never void honest updates).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub(in crate::sync) fn claim_foreign_loro_windows_with_policy<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &ClaimForeignLoroWindowsInput<'_>,
) -> Result<ClaimedOrphanSummary, RepoError> {
    if input.policy == LoroWindowPolicy::Disabled {
        return Ok(ClaimedOrphanSummary::default());
    }
    let allow_count = input.policy == LoroWindowPolicy::CountVisibleDeaths;
    run_in_savepoint(storage, "claim_foreign_loro_windows", |tx| {
        let foreign =
            list_foreign_loro_windows(tx, input.app_kind, input.local_id, input.own_lifetime_id)?;
        let mut summary = ClaimedOrphanSummary::default();
        if foreign.is_empty() {
            return Ok(summary);
        }
        for win in foreign {
            let update_ids = parse_update_id_list(&win.update_ids);
            let verdict = judge_orphan_window(
                &OrphanWindow {
                    counts: win.counts && allow_count,
                    document_id: &win.document_id,
                    judge: &win.judge,
                    kind: to_judge_kind(win.kind),
                    update_ids: &update_ids,
                },
                &OrphanClaimContext {
                    document_id: input.document_id,
                    ended_failed: false,
                    ended_hidden: false,
                    judge: input.judge,
                },
            );
            match verdict {
                OrphanVerdict::Count { update_id } => {
                    if let Some(attempts) = record_loro_runtime_attempt(
                        tx,
                        &LoroRuntimeAttemptInput {
                            app_kind: input.app_kind,
                            local_id: input.local_id,
                            document_id: input.document_id,
                            update_id: &update_id,
                            judge: input.judge,
                            message: LORO_CRASH_ATTEMPT_MESSAGE,
                            now_iso: input.now_iso,
                        },
                    )? {
                        summary.counted_attempts.push((update_id, attempts));
                    }
                }
                OrphanVerdict::Isolate { suspects } => {
                    let current = load_loro_isolation(tx, input.app_kind, input.local_id)?;
                    let next = transition_loro_isolation(
                        current,
                        true,
                        input.document_id,
                        &suspects,
                        false,
                    );
                    save_loro_isolation(tx, input.app_kind, input.local_id, &next)?;
                    summary.isolated_windows = summary.isolated_windows.saturating_add(1);
                }
                OrphanVerdict::Discard => {
                    summary.discarded_windows = summary.discarded_windows.saturating_add(1);
                }
            }
            let _ = delete_own_loro_window(
                tx,
                input.app_kind,
                input.local_id,
                &win.lifetime_id,
                &win.window_id,
            )?;
        }
        Ok(summary)
    })
}

/// Claims orphaned windows for `(app_kind, local_id, document_id)` using
/// `exec`'s lifetime ID and policy. Returns immediately when `exec` runs under
/// [`LoroWindowPolicy::Disabled`] (e.g. CLI) and refuses to charge attempts
/// under [`LoroWindowPolicy::IsolateOnly`].
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub(in crate::sync) fn claim_foreign_loro_windows_for_exec<S: StoragePort + ?Sized>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    doc: LoroDocScope<'_>,
    judge: &str,
    now_ms: u64,
    now_iso: &str,
) -> Result<ClaimedOrphanSummary, RepoError> {
    let policy = exec.loro_window_policy();
    if policy == LoroWindowPolicy::Disabled {
        return Ok(ClaimedOrphanSummary::default());
    }
    let own_lifetime_id = exec.ensure_loro_lifetime_id(now_ms);
    claim_foreign_loro_windows_with_policy(
        storage,
        &ClaimForeignLoroWindowsInput {
            app_kind: doc.app_kind,
            local_id: doc.local_id,
            document_id: doc.document_id.as_str(),
            own_lifetime_id: &own_lifetime_id,
            judge,
            now_iso,
            policy,
        },
    )
}

/// Returns `Some(1)` (`maxPageUpdates: 1`) while `(app_kind, local_id)` is
/// isolating suspect updates for `document_id`, or `None` otherwise.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn read_isolating_page_limit<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<Option<u32>, RepoError> {
    match load_loro_isolation(storage, app_kind, local_id)? {
        LoroIsolation::Isolating {
            document_id: iso_doc,
            suspects,
        } if iso_doc == document_id && !suspects.is_empty() => Ok(Some(1)),
        _ => Ok(None),
    }
}

/// Returns `true` if `(app_kind, local_id)` has any foreign orphaned window or
/// active isolation for `document_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub(in crate::sync) fn scope_needs_isolated_pull<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    own_lifetime_id: &str,
) -> Result<bool, RepoError> {
    if read_isolating_page_limit(storage, app_kind, local_id, document_id)?.is_some() {
        return Ok(true);
    }
    let foreign = list_foreign_loro_windows(storage, app_kind, local_id, own_lifetime_id)?;
    Ok(!foreign.is_empty())
}

/// Advances (or clears) `document_loro_isolation` after a page commits
/// `processed_update_ids` (accepted + final/deterministic voids, excluding
/// deferred updates).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub(in crate::sync) fn advance_loro_isolation_after_page<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    processed_update_ids: &[String],
    pull_completed: bool,
) -> Result<(), RepoError> {
    let current = load_loro_isolation(tx, app_kind, local_id)?;
    if matches!(current, LoroIsolation::Free) {
        return Ok(());
    }
    let next = transition_loro_isolation(
        current,
        false,
        document_id,
        processed_update_ids,
        pull_completed,
    );
    save_loro_isolation(tx, app_kind, local_id, &next)
}

/// Durably commits a `document_loro_windows` row before invoking Loro on
/// `update_ids` (`RecordBeforeImport`).
///
/// When `kind == History` or another window of `scope.lifetime_id` is already
/// open, marks all open windows of `scope.lifetime_id` non-counting
/// (`mark_loro_windows_not_counting`) so concurrent work never misattributes a
/// death (`KilledAttemptsAreIsolated`).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub(in crate::sync) fn open_loro_window<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: LoroDocScope<'_>,
    scope: LoroReadWindowScope<'_>,
    kind: RepoWindowKind,
    update_ids: &[String],
    judge: &str,
    now_iso: &str,
) -> Result<bool, RepoError> {
    if update_ids.is_empty() {
        return Ok(false);
    }
    run_in_savepoint(storage, "open_loro_window", |tx| {
        let has_other_open = has_open_loro_window_for_lifetime(tx, scope.lifetime_id)?;
        if kind == RepoWindowKind::History || has_other_open {
            let _ = mark_loro_windows_not_counting(tx, scope.lifetime_id)?;
        }
        let counts = scope.counts
            && kind == RepoWindowKind::Read
            && !has_other_open
            && update_ids.len() == 1;
        write_loro_window(
            tx,
            &DocumentLoroWindow {
                app_kind: doc.app_kind.to_owned(),
                local_id: doc.local_id.to_owned(),
                lifetime_id: scope.lifetime_id.to_owned(),
                window_id: scope.window_id.to_owned(),
                document_id: doc.document_id.as_str().to_owned(),
                update_ids: encode_update_id_list(update_ids),
                counts,
                judge: judge.to_owned(),
                opened_at: now_iso.to_owned(),
                kind,
            },
        )
    })
}

/// Opens a durable `Read` window for the unsettled updates on `updates`
/// (excluding `known_final_voids`) when `window` is supplied.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub(in crate::sync) fn open_pull_read_window_if_needed<'a, S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: LoroDocScope<'_>,
    window: Option<LoroReadWindowScope<'a>>,
    updates: &[crate::sync::documents::document_sync_wire::DocumentSyncUpdateWire],
    known_final_voids: &tearleads_core::canonical::StringMap<
        tearleads_client::repos::verdicts::DocumentVoidStage,
    >,
    judge: &str,
    now_iso: &str,
) -> Result<Option<LoroReadWindowScope<'a>>, RepoError> {
    let Some(scope) = window else {
        return Ok(None);
    };
    let unsettled_ids: Vec<String> = updates
        .iter()
        .filter(|u| !known_final_voids.contains_key(u.id.as_str()))
        .map(|u| u.id.clone())
        .collect();
    if open_loro_window(
        storage,
        doc,
        scope,
        RepoWindowKind::Read,
        &unsettled_ids,
        judge,
        now_iso,
    )? {
        Ok(Some(scope))
    } else {
        Ok(None)
    }
}

/// CAS-deletes this window's own `document_loro_windows` row.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub(in crate::sync) fn close_loro_window<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    scope: LoroReadWindowScope<'_>,
) -> Result<bool, RepoError> {
    delete_own_loro_window(
        storage,
        app_kind,
        local_id,
        scope.lifetime_id,
        scope.window_id,
    )
}

/// Computes the next pull page's frontier and enforces the normal (64-page) or
/// isolating (4,096-page) per-sync page ceiling.
pub(in crate::sync) fn next_pull_page_frontier<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: LoroDocScope<'_>,
    base_frontier: DocumentPullFrontier,
    page_count: u32,
    frontier_version_vector: String,
    next_cursor: String,
) -> Result<(DocumentPullFrontier, DocumentPullFrontier, u32), SyncError> {
    let document_id = doc.document_id.as_str();
    let next_max_updates =
        read_isolating_page_limit(storage, doc.app_kind, doc.local_id, document_id)?;
    let page_limit =
        max_pull_pages_for(next_max_updates.is_some() || base_frontier.max_page_updates.is_some());
    let next_page_count = page_count.saturating_add(1);
    if next_page_count >= page_limit {
        return Err(SyncError::Protocol(format!(
            "document pull exceeded {page_limit} pages for {document_id}"
        )));
    }
    let mut next_frontier = base_frontier.clone();
    next_frontier.local_version_vector = Some(frontier_version_vector);
    next_frontier.max_page_updates = next_max_updates;
    next_frontier.processed_through_update_id = None;
    next_frontier.pull_cursor = Some(next_cursor);
    Ok((base_frontier, next_frontier, next_page_count))
}
