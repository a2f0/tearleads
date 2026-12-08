//! Process-local bounded handle store for `StepPrincipalPolicy` carries and
//! finalized detached summaries.
//!
//! Storing carries and summaries inside Rust memory behind single-use opaque
//! handles ensures no caller can forge, mutate, replay, or suppress streamed
//! roots, counts, admin lists, duplicate flags, or deferred refusals.

use std::sync::{Mutex, PoisonError};

use super::super::items::PrincipalCollectionKind;
use crate::keying::{JsValue, KeyingResult, refuse_error};

const MAX_STORED_CARRIES: usize = 64;
const MAX_STORED_SUMMARIES: usize = 256;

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
    pub(super) matched_admins: Vec<String>,
}

pub(super) enum CarryState {
    Collection {
        mode: CollectionStep,
        primary: Vec<u8>,
        secondary: Option<Vec<u8>>,
        last_key: String,
        count: usize,
        dup: bool,
        admins: Vec<String>,
    },
    Payload {
        hash_state: Vec<u8>,
    },
}

pub(super) enum DetachedSummary {
    Projection(DetachedProjectionSummary),
    Grants(KeyingResult<(String, usize)>),
    MemberEnvelopes(KeyingResult<(String, String)>),
    PayloadHash(String),
}

struct StepStore {
    next_id: u64,
    carries: Vec<(u64, CarryState)>,
    summaries: Vec<(u64, DetachedSummary)>,
}

impl StepStore {
    const fn new() -> Self {
        Self {
            next_id: 1,
            carries: Vec::new(),
            summaries: Vec::new(),
        }
    }

    fn alloc_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        id
    }

    fn insert_carry(&mut self, state: CarryState) -> u64 {
        if self.carries.len() >= MAX_STORED_CARRIES {
            self.carries.remove(0);
        }
        let id = self.alloc_id();
        self.carries.push((id, state));
        id
    }

    fn take_carry(&mut self, id: u64) -> Option<CarryState> {
        let pos = self.carries.iter().position(|(stored, _)| *stored == id)?;
        Some(self.carries.remove(pos).1)
    }

    fn insert_summary(&mut self, summary: DetachedSummary) -> u64 {
        if self.summaries.len() >= MAX_STORED_SUMMARIES {
            self.summaries.remove(0);
        }
        let id = self.alloc_id();
        self.summaries.push((id, summary));
        id
    }

    fn take_summary(&mut self, id: u64) -> Option<DetachedSummary> {
        let pos = self
            .summaries
            .iter()
            .position(|(stored, _)| *stored == id)?;
        Some(self.summaries.remove(pos).1)
    }
}

static STEP_STORE: Mutex<Option<StepStore>> = Mutex::new(None);

fn with_store<T>(f: impl FnOnce(&mut StepStore) -> T) -> T {
    let mut guard = STEP_STORE.lock().unwrap_or_else(PoisonError::into_inner);
    let store = guard.get_or_insert_with(StepStore::new);
    f(store)
}

pub(super) fn parse_handle_id(value: JsValue<'_>) -> Option<u64> {
    value
        .well_formed_str()
        .and_then(|text| text.parse::<u64>().ok())
        .filter(|&id| id > 0)
}

pub(super) fn insert_carry(state: CarryState) -> u64 {
    with_store(|store| store.insert_carry(state))
}

pub(super) fn take_carry(id: u64) -> Option<CarryState> {
    with_store(|store| store.take_carry(id))
}

pub(super) fn insert_summary(summary: DetachedSummary) -> u64 {
    with_store(|store| store.insert_summary(summary))
}

pub(super) fn take_detached_projection(
    value: JsValue<'_>,
) -> KeyingResult<DetachedProjectionSummary> {
    let Some(id) = parse_handle_id(value) else {
        return refuse_error("detached projection handle is invalid");
    };
    match with_store(|store| store.take_summary(id)) {
        Some(DetachedSummary::Projection(summary)) => Ok(summary),
        _ => refuse_error("unknown or consumed detached projection handle"),
    }
}

pub(super) fn take_detached_grants(
    value: JsValue<'_>,
) -> KeyingResult<KeyingResult<(String, usize)>> {
    let Some(id) = parse_handle_id(value) else {
        return refuse_error("detached grants handle is invalid");
    };
    match with_store(|store| store.take_summary(id)) {
        Some(DetachedSummary::Grants(summary)) => Ok(summary),
        _ => refuse_error("unknown or consumed detached grants handle"),
    }
}

pub(super) fn take_detached_envelopes(
    value: JsValue<'_>,
) -> KeyingResult<KeyingResult<(String, String)>> {
    let Some(id) = parse_handle_id(value) else {
        return refuse_error("detached member envelopes handle is invalid");
    };
    match with_store(|store| store.take_summary(id)) {
        Some(DetachedSummary::MemberEnvelopes(summary)) => Ok(summary),
        _ => refuse_error("unknown or consumed detached member envelopes handle"),
    }
}

pub(super) fn take_detached_payload_hash(value: JsValue<'_>) -> KeyingResult<String> {
    let Some(id) = parse_handle_id(value) else {
        return refuse_error("detached payload hash handle is invalid");
    };
    match with_store(|store| store.take_summary(id)) {
        Some(DetachedSummary::PayloadHash(hash)) => Ok(hash),
        _ => refuse_error("unknown or consumed detached payload hash handle"),
    }
}
