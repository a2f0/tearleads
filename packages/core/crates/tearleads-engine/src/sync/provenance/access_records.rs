//! Savepoint-atomic persistence of verified `container.*` and
//! `document.link|unlink|purge` provenance records.
//!
//! Wire JSON parsing lives in [`super::provenance_parse`]; persistence helpers
//! here accept typed [`VerifiedAccessEventAttributionRecord`] values.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_attribution::{
    VerifiedAccessEventAttributionRecord, record_container_verified_attribution,
};
use tearleads_core::canonical::StringSet;

pub(in crate::sync) use super::provenance_parse::extract_document_projection_events;
use super::provenance_parse::extract_signature_folder_events;
pub(crate) use super::provenance_parse::{
    RawAccessEventRef, extract_access_event_from_bundle, extract_access_event_from_plan_head,
    extract_access_event_from_raw,
};
use crate::sync::mutations::projection_signers::Signatures;

/// Persists a single extracted verified access-event attribution record into
/// `container_verified_attribution` when present.
pub(crate) fn record_verified_access_event<S: StoragePort + ?Sized>(
    storage: &mut S,
    record: Option<VerifiedAccessEventAttributionRecord>,
) -> Result<(), RepoError> {
    if let Some(rec) = record {
        record_container_verified_attribution(storage, &[rec])?;
    }
    Ok(())
}

/// Persists verified container access-event records directly from the
/// cryptographically verified folder manifest bundles held inside `only_folders`.
/// Fails closed (writes nothing) when `only_folders` is `None`.
pub(in crate::sync) fn record_verified_signature_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    only_folders: Option<&Signatures>,
) -> Result<(), RepoError> {
    let Some(sigs) = only_folders else {
        return Ok(());
    };
    let mut records = Vec::new();
    let mut seen = StringSet::new();
    extract_signature_folder_events(Some(sigs), &mut seen, &mut records);
    record_container_verified_attribution(storage, &records)
}

/// Persists pre-extracted verified document and container access-event records.
pub(in crate::sync) fn record_verified_document_events<S: StoragePort + ?Sized>(
    storage: &mut S,
    records: &[VerifiedAccessEventAttributionRecord],
) -> Result<(), RepoError> {
    record_container_verified_attribution(storage, records)
}
