//! Durable Loro crash-window tracking, orphan-window claiming, and single-update
//! isolation for document sync pulls and raw history verification
//! (`formal/tla/document-sync/VoidUpdateProgress.tla`, `#3194`).

use std::sync::atomic::{AtomicU64, Ordering};

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::document_runtime::{
    DocumentLoroWindow, LoroWindowKind as RepoWindowKind, delete_own_loro_window,
    get_loro_isolation, has_open_loro_window_for_lifetime, list_foreign_loro_windows,
    mark_loro_windows_not_counting, set_loro_isolation, write_loro_window,
};
use tearleads_client::repos::verdicts::{LoroRuntimeAttemptInput, record_loro_runtime_attempt};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_client::subsystems::loro::{
    LoroIsolation, LoroWindowKind as JudgeWindowKind, OrphanVerdict, judge_orphan_window,
    transition_loro_isolation,
};

use super::executor::DefaultSyncLaneExecutor;

static NEXT_LORO_LIFETIME_SEQ: AtomicU64 = AtomicU64::new(1);

const LORO_CRASH_ATTEMPT_MESSAGE: &str = "Loro process terminated while reading update";

/// Per-process Loro lifetime & open-window tracking held by
/// [`DefaultSyncLaneExecutor`].
#[derive(Debug, Clone, Default)]
pub(super) struct LoroLifetimeState {
    lifetime_id: Option<String>,
    next_window_seq: u64,
    open_windows: u32,
    failed_in_lifetime: bool,
}

/// Borrowed descriptor of one active Loro window in a process lifetime.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoroReadWindowScope<'a> {
    /// Process/worker lifetime ID stored in `document_loro_windows.lifetime_id`.
    pub lifetime_id: &'a str,
    /// Unique window ID within `lifetime_id` stored in `document_loro_windows.window_id`.
    pub window_id: &'a str,
    /// `true` when this lifetime has met no prior failure and has no other open
    /// window, so a single-update crash counts an attempt toward that update.
    pub counts: bool,
}

/// Owned descriptor returned by [`DefaultSyncLaneExecutor::begin_loro_read_window`]
/// and [`DefaultSyncLaneExecutor::begin_loro_history_window`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct OwnedLoroWindowScope {
    lifetime_id: String,
    window_id: String,
    counts: bool,
}

impl OwnedLoroWindowScope {
    #[must_use]
    pub(super) fn as_ref(&self) -> LoroReadWindowScope<'_> {
        LoroReadWindowScope {
            lifetime_id: &self.lifetime_id,
            window_id: &self.window_id,
            counts: self.counts,
        }
    }
}

/// Summary of ended-lifetime windows claimed for one `(app_kind, local_id)` scope.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClaimedOrphanSummary {
    /// Single-update orphans charged as `loro_runtime` attempts (`(update_id, next_attempts)`).
    pub counted_attempts: Vec<(String, i64)>,
    /// Number of foreign windows whose updates were added to `document_loro_isolation`.
    pub isolated_windows: usize,
    /// Number of foreign windows discarded (history, mismatched judge/doc, or empty).
    pub discarded_windows: usize,
}

impl DefaultSyncLaneExecutor {
    /// Configures an explicit Loro crash-window `lifetime_id` for this executor
    /// (builder helper useful in tests and deterministic simulations).
    #[must_use]
    pub fn with_loro_lifetime_id(mut self, lifetime_id: impl Into<String>) -> Self {
        self.set_loro_lifetime_id(lifetime_id);
        self
    }

    /// Sets this executor's Loro crash-window `lifetime_id`.
    pub fn set_loro_lifetime_id(&mut self, lifetime_id: impl Into<String>) {
        let id = lifetime_id.into();
        if !id.is_empty() {
            self.loro_lifetime.lifetime_id = Some(id);
        }
    }

    /// Returns this executor's current Loro crash-window `lifetime_id`, if assigned.
    #[must_use]
    pub fn loro_lifetime_id(&self) -> Option<&str> {
        self.loro_lifetime.lifetime_id.as_deref()
    }

    pub(super) fn carry_over_loro_lifetime_from(&mut self, prev: &Self) {
        if self.loro_lifetime.lifetime_id.is_none()
            && let Some(ref prev_id) = prev.loro_lifetime.lifetime_id
        {
            self.loro_lifetime.lifetime_id = Some(prev_id.clone());
            self.loro_lifetime.next_window_seq = prev.loro_lifetime.next_window_seq;
            self.loro_lifetime.failed_in_lifetime = prev.loro_lifetime.failed_in_lifetime;
        }
    }

    pub(super) fn ensure_loro_lifetime_id(&mut self, now_ms: u64) -> String {
        if let Some(ref existing) = self.loro_lifetime.lifetime_id {
            return existing.clone();
        }
        let seq = NEXT_LORO_LIFETIME_SEQ.fetch_add(1, Ordering::Relaxed);
        let fresh = format!("life-{now_ms}-{seq}");
        self.loro_lifetime.lifetime_id = Some(fresh.clone());
        fresh
    }

    fn begin_loro_window(&mut self, now_ms: u64, allow_count: bool) -> OwnedLoroWindowScope {
        let lifetime_id = self.ensure_loro_lifetime_id(now_ms);
        self.loro_lifetime.next_window_seq = self.loro_lifetime.next_window_seq.saturating_add(1);
        let window_id = format!("w-{}", self.loro_lifetime.next_window_seq);
        let counts = allow_count
            && !self.loro_lifetime.failed_in_lifetime
            && self.loro_lifetime.open_windows == 0;
        self.loro_lifetime.open_windows = self.loro_lifetime.open_windows.saturating_add(1);
        OwnedLoroWindowScope {
            lifetime_id,
            window_id,
            counts,
        }
    }

    pub(super) fn begin_loro_read_window(&mut self, now_ms: u64) -> OwnedLoroWindowScope {
        self.begin_loro_window(now_ms, true)
    }

    pub(super) fn begin_loro_history_window(&mut self, now_ms: u64) -> OwnedLoroWindowScope {
        self.begin_loro_window(now_ms, false)
    }

    pub(super) fn end_loro_window(&mut self) {
        self.loro_lifetime.open_windows = self.loro_lifetime.open_windows.saturating_sub(1);
    }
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

/// Atomically claims all orphaned `document_loro_windows` rows for
/// `(app_kind, local_id)` belonging to ended lifetimes (`lifetime_id != own_lifetime_id`),
/// classifying each through [`judge_orphan_window`], recording `loro_runtime`
/// attempts or updating `document_loro_isolation`, and CAS-deleting the claimed
/// rows inside one savepoint.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn claim_foreign_loro_windows<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    own_lifetime_id: &str,
    judge: &str,
    now_iso: &str,
) -> Result<ClaimedOrphanSummary, RepoError> {
    run_in_savepoint(storage, "claim_foreign_loro_windows", |tx| {
        let foreign = list_foreign_loro_windows(tx, app_kind, local_id, own_lifetime_id)?;
        let mut summary = ClaimedOrphanSummary::default();
        if foreign.is_empty() {
            return Ok(summary);
        }
        for win in foreign {
            let update_ids = parse_update_id_list(&win.update_ids);
            let verdict = judge_orphan_window(
                win.counts,
                &win.document_id,
                &win.judge,
                to_judge_kind(win.kind),
                &update_ids,
                document_id,
                false,
                false,
                judge,
            );
            match verdict {
                OrphanVerdict::Count { update_id } => {
                    if let Some(attempts) = record_loro_runtime_attempt(
                        tx,
                        &LoroRuntimeAttemptInput {
                            app_kind,
                            local_id,
                            document_id,
                            update_id: &update_id,
                            judge,
                            message: LORO_CRASH_ATTEMPT_MESSAGE,
                            now_iso,
                        },
                    )? {
                        summary.counted_attempts.push((update_id, attempts));
                    }
                }
                OrphanVerdict::Isolate { suspects } => {
                    let current = load_loro_isolation(tx, app_kind, local_id)?;
                    let next =
                        transition_loro_isolation(current, true, document_id, &suspects, false);
                    save_loro_isolation(tx, app_kind, local_id, &next)?;
                    summary.isolated_windows = summary.isolated_windows.saturating_add(1);
                }
                OrphanVerdict::Discard => {
                    summary.discarded_windows = summary.discarded_windows.saturating_add(1);
                }
            }
            let _ =
                delete_own_loro_window(tx, app_kind, local_id, &win.lifetime_id, &win.window_id)?;
        }
        Ok(summary)
    })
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
pub(super) fn scope_needs_isolated_pull<S: StoragePort + ?Sized>(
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
pub(super) fn advance_loro_isolation_after_page<S: StoragePort + ?Sized>(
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
#[allow(clippy::too_many_arguments)]
pub(super) fn open_loro_window<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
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
                app_kind: app_kind.to_owned(),
                local_id: local_id.to_owned(),
                lifetime_id: scope.lifetime_id.to_owned(),
                window_id: scope.window_id.to_owned(),
                document_id: document_id.to_owned(),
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
#[allow(clippy::too_many_arguments)]
pub(super) fn open_pull_read_window_if_needed<'a, S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    window: Option<LoroReadWindowScope<'a>>,
    updates: &[super::document_sync_wire::DocumentSyncUpdateWire],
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
        app_kind,
        local_id,
        document_id,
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
pub(super) fn close_loro_window<S: StoragePort + ?Sized>(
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
