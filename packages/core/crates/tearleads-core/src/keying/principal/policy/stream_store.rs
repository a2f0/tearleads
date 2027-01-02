//! Process-local bounded handle store for `StepPrincipalPolicy` carries and
//! finalized detached summaries.
//!
//! Storing carries and summaries inside Rust memory behind sequential `u64`
//! single-use handles ensures a caller cannot mutate, replay, or suppress
//! streamed roots, counts, member lookups, transition flags, or deferred
//! refusals; every summary root is bound to the signed state that consumes it.

use std::sync::{Mutex, PoisonError};

use super::super::items::PrincipalCollectionKind;
use crate::keying::{JsValue, KeyingResult, refuse_error};

const MAX_STORED_ENTRIES: usize = 320;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum CollectionStep {
    Projection,
    Grants,
    MemberEnvelopes,
}

impl CollectionStep {
    pub(super) const fn kind(self) -> PrincipalCollectionKind {
        match self {
            Self::Projection => PrincipalCollectionKind::Projection,
            Self::Grants => PrincipalCollectionKind::Grants,
            Self::MemberEnvelopes => PrincipalCollectionKind::MemberEnvelopes,
        }
    }

    pub(super) const fn has_secondary(self) -> bool {
        matches!(self, Self::Projection | Self::MemberEnvelopes)
    }
}

/// Core-owned summary of a streamed projection, referenced by opaque handle.
pub(super) struct DetachedProjectionSummary {
    pub(super) projection_root: String,
    pub(super) membership_root: String,
    pub(super) member_count: usize,
    pub(super) duplicate_seen: bool,
    /// Exact user IDs checked across every chunk of this stream.
    pub(super) queried_users: Vec<String>,
    /// Flat triples `[user_id, "1" | "", identity_bundle_fingerprint]` for queried members.
    pub(super) matched_triples: Vec<String>,
}

/// Core-owned summary of a streamed projection or grants transition diff.
pub(super) struct DetachedDiff {
    pub(super) is_grants: bool,
    pub(super) prev_root: String,
    pub(super) curr_root: String,
    pub(super) shrunk_or_dropped: bool,
    pub(super) identity_changed: bool,
}

/// Detached signer key set stored as parallel `Vec<String>` (`[uid, fp, ...]`)
/// and `Vec<Vec<u8>>` (`[public_key, ...]`) to avoid extra `Vec` monomorphizations.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct DetachedSignerKeys {
    pub(super) meta: Vec<String>,
    pub(super) keys: Vec<Vec<u8>>,
}

pub(super) enum CarryState {
    Collection {
        mode: CollectionStep,
        primary: Vec<u8>,
        secondary: Option<Vec<u8>>,
        last_key: String,
        count: usize,
        dup: bool,
        queried: Vec<String>,
        matched: Vec<String>,
    },
    Diff {
        is_grants: bool,
        prev_hash: Option<Vec<u8>>,
        curr_hash: Option<Vec<u8>>,
        last_key: String,
        shrunk_or_dropped: bool,
        identity_changed: bool,
    },
    SignerKeys(DetachedSignerKeys),
    Payload(Vec<u8>),
}

pub(super) enum DetachedSummary {
    Projection(KeyingResult<DetachedProjectionSummary>),
    Grants(KeyingResult<(String, usize)>),
    MemberEnvelopes(KeyingResult<(String, String)>),
    Diff(KeyingResult<DetachedDiff>),
    SignerKeys(DetachedSignerKeys),
    PayloadHash(String),
}

enum StoredEntry {
    Carry(CarryState),
    Summary(DetachedSummary),
}

struct StepStore {
    next_id: u64,
    entries: Vec<(u64, StoredEntry)>,
}

impl StepStore {
    const fn new() -> Self {
        Self {
            next_id: 1,
            entries: Vec::new(),
        }
    }

    fn insert(&mut self, entry: StoredEntry) -> u64 {
        if self.entries.len() >= MAX_STORED_ENTRIES {
            let evict = self
                .entries
                .iter()
                .position(|(_, item)| matches!(item, StoredEntry::Summary(_)))
                .unwrap_or(0);
            self.entries.remove(evict);
        }
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        self.entries.push((id, entry));
        id
    }

    fn take(&mut self, id: u64) -> Option<StoredEntry> {
        let pos = self.entries.iter().position(|(stored, _)| *stored == id)?;
        Some(self.entries.remove(pos).1)
    }
}

static STEP_STORE: Mutex<Option<StepStore>> = Mutex::new(None);

#[inline(never)]
fn store_insert(entry: StoredEntry) -> u64 {
    let mut guard = STEP_STORE.lock().unwrap_or_else(PoisonError::into_inner);
    guard.get_or_insert_with(StepStore::new).insert(entry)
}

#[inline(never)]
fn store_take(id: u64) -> Option<StoredEntry> {
    let mut guard = STEP_STORE.lock().unwrap_or_else(PoisonError::into_inner);
    guard.get_or_insert_with(StepStore::new).take(id)
}

pub(super) fn parse_handle_id(value: JsValue<'_>) -> Option<u64> {
    value
        .well_formed_str()
        .and_then(|text| text.parse::<u64>().ok())
        .filter(|&id| id > 0)
}

pub(super) fn insert_carry(state: CarryState) -> u64 {
    store_insert(StoredEntry::Carry(state))
}

pub(super) fn take_carry(id: u64) -> Option<CarryState> {
    match store_take(id) {
        Some(StoredEntry::Carry(state)) => Some(state),
        _ => None,
    }
}

pub(super) fn insert_summary(summary: DetachedSummary) -> u64 {
    store_insert(StoredEntry::Summary(summary))
}

pub(super) fn drop_detached_handle(id: Option<u64>) {
    if let Some(id) = id {
        let _ = store_take(id);
    }
}

/// Takes the summary behind a handle. `what` names it in a refusal.
#[inline(never)]
fn take_summary(id: Option<u64>, what: &str) -> KeyingResult<DetachedSummary> {
    let Some(id) = id else {
        return refuse_error(format!("detached {what} handle is invalid"));
    };
    match store_take(id) {
        Some(StoredEntry::Summary(summary)) => Ok(summary),
        _ => missing(what),
    }
}

#[inline(never)]
fn missing<T>(what: &str) -> KeyingResult<T> {
    refuse_error(format!("unknown or consumed detached {what} handle"))
}

pub(super) fn take_detached_projection(
    value: JsValue<'_>,
) -> KeyingResult<KeyingResult<DetachedProjectionSummary>> {
    const WHAT: &str = "projection";
    match take_summary(parse_handle_id(value), WHAT)? {
        DetachedSummary::Projection(summary) => Ok(summary),
        _ => missing(WHAT),
    }
}

pub(super) fn take_detached_grants(
    value: JsValue<'_>,
) -> KeyingResult<KeyingResult<(String, usize)>> {
    const WHAT: &str = "grants";
    match take_summary(parse_handle_id(value), WHAT)? {
        DetachedSummary::Grants(summary) => Ok(summary),
        _ => missing(WHAT),
    }
}

pub(super) fn take_detached_envelopes(
    value: JsValue<'_>,
) -> KeyingResult<KeyingResult<(String, String)>> {
    const WHAT: &str = "member envelopes";
    match take_summary(parse_handle_id(value), WHAT)? {
        DetachedSummary::MemberEnvelopes(summary) => Ok(summary),
        _ => missing(WHAT),
    }
}

pub(super) fn take_detached_diff(
    id: Option<u64>,
    is_grants: bool,
) -> KeyingResult<KeyingResult<DetachedDiff>> {
    let what = if is_grants {
        "grants diff"
    } else {
        "projection diff"
    };
    match take_summary(id, what)? {
        DetachedSummary::Diff(Ok(diff)) if diff.is_grants == is_grants => Ok(Ok(diff)),
        DetachedSummary::Diff(Err(refusal)) => Ok(Err(refusal)),
        _ => missing(what),
    }
}

pub(super) fn take_detached_signer_keys(value: JsValue<'_>) -> KeyingResult<DetachedSignerKeys> {
    const WHAT: &str = "signer keys";
    match take_summary(parse_handle_id(value), WHAT)? {
        DetachedSummary::SignerKeys(keys) => Ok(keys),
        _ => missing(WHAT),
    }
}

pub(super) fn take_detached_payload_hash(value: JsValue<'_>) -> KeyingResult<String> {
    const WHAT: &str = "payload hash";
    match take_summary(parse_handle_id(value), WHAT)? {
        DetachedSummary::PayloadHash(hash) => Ok(hash),
        _ => missing(WHAT),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_eviction_preserves_active_carry() {
        let mut store = StepStore::new();
        let carry_id = store.insert(StoredEntry::Carry(CarryState::Payload(vec![1, 2, 3])));
        for _ in 0..(MAX_STORED_ENTRIES + 5) {
            let _ = store.insert(StoredEntry::Summary(DetachedSummary::PayloadHash(
                String::new(),
            )));
        }
        assert!(matches!(
            store.take(carry_id),
            Some(StoredEntry::Carry(CarryState::Payload(_)))
        ));
    }
}
