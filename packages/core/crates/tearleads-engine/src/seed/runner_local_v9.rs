//! Local schema-v9 Continuity seeding helpers: Trash system container,
//! local `organization_profile` rename (with tail reconstruction & queued
//! delta), multi-folder `linkedDocuments` DAG links, and
//! `set_container_primary_document` (`primaryDocumentId`).

use tearleads_client::ports::{PortError, RngPort, StoragePort};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, find_document_by_server_id, get_document, get_document_projection,
    upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, append_history_updates,
    save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;

use crate::crdt::document_shape::{read_raw_structured_fields, write_structured_fields};
use crate::crdt::{
    encode_base64, encode_version_vector, export_full_history_snapshot, export_updates_since,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::sync::{hex_lower, resolve_record_writer};

use super::SeedError;
use super::deterministic::derive_stable_document_id;
use super::document_local_persist::build_queued_history_row;
use super::runner::SeedContinuityLocalInput;

/// Deterministic counter-mode SHA-256 [`RngPort`] scoped to a local seed edit
/// so offline unit tests stay reproducible while producing valid RFC-4122 UUIDs.
pub(super) struct SeedDeterministicRng {
    seed: [u8; 32],
    counter: u64,
}

impl SeedDeterministicRng {
    pub(super) fn new(signing_private_key: &[u8], domain: &str, scope: &str, salt: &str) -> Self {
        let mut buf = Vec::with_capacity(
            signing_private_key.len() + domain.len() + scope.len() + salt.len() + 3,
        );
        buf.extend_from_slice(signing_private_key);
        buf.push(0);
        buf.extend_from_slice(domain.as_bytes());
        buf.push(0);
        buf.extend_from_slice(scope.as_bytes());
        buf.push(0);
        buf.extend_from_slice(salt.as_bytes());
        Self {
            seed: sha256_bytes(&buf),
            counter: 0,
        }
    }
}

impl RngPort for SeedDeterministicRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        let mut offset = 0;
        while offset < dest.len() {
            let mut input = [0_u8; 40];
            input[..32].copy_from_slice(&self.seed);
            input[32..].copy_from_slice(&self.counter.to_le_bytes());
            self.counter = self.counter.wrapping_add(1);
            let block = sha256_bytes(&input);
            let remaining = dest.len() - offset;
            let take = remaining.min(block.len());
            if let (Some(dst), Some(src)) = (dest.get_mut(offset..offset + take), block.get(..take))
            {
                dst.copy_from_slice(src);
            }
            offset += take;
        }
        Ok(())
    }
}

pub(super) fn effective_runtime_seed(
    runtime_peer_seed: Option<&str>,
    signing_private_key: &[u8],
    writer_user_id: &str,
) -> String {
    if let Some(seed) = runtime_peer_seed.filter(|s| !s.trim().is_empty()) {
        return seed.to_owned();
    }
    let mut buf = Vec::with_capacity(signing_private_key.len() + writer_user_id.len() + 24);
    buf.extend_from_slice(b"tearleads:seed-peer:v1:");
    buf.extend_from_slice(signing_private_key);
    buf.push(0);
    buf.extend_from_slice(writer_user_id.as_bytes());
    hex_lower(&sha256_bytes(&buf))
}

/// Applies `desired_name` to an `organization_profile` Loro document when its
/// current `name` field is blank or still `"Personal Org"`, returning the
/// exported CRDT delta bytes or `None` when the profile is already renamed.
///
/// # Errors
/// Returns [`SeedError`] if writing fields or exporting Loro updates fails.
pub fn prepare_org_profile_rename_delta(
    doc: &loro::LoroDoc,
    desired_name: &str,
) -> Result<Option<Vec<u8>>, SeedError> {
    let trimmed = desired_name.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let current_name = read_raw_structured_fields(doc)
        .into_iter()
        .find_map(|(k, v)| match (k.as_str(), v) {
            ("name", tearleads_client::projectors::RawFieldValue::String(s)) => Some(s),
            _ => None,
        })
        .unwrap_or_default();
    if !current_name.trim().is_empty() && current_name.trim() != "Personal Org" {
        return Ok(None);
    }
    let before_vv = encode_version_vector(doc);
    let mut patch = StringMap::new();
    patch.insert("name".to_owned(), Some(trimmed.to_owned()));
    write_structured_fields(doc, &patch)?;
    doc.commit();
    let delta_bytes = export_updates_since(doc, Some(&before_vv))?;
    if delta_bytes.is_empty() {
        return Ok(None);
    }
    Ok(Some(delta_bytes))
}

/// Renames an already-present local `organization_profile` document
/// (`org-profile:{org_id}`) to `organization_name` if its reconstructed state
/// (checkpoint + tail updates) is blank or still `"Personal Org"`, queueing a
/// `QueuedLocal` delta so signed-in accounts upload the rename cleanly.
///
/// If `org-profile:{org_id}` is not stored locally yet, this skips silently:
/// `Organization Metadata` is server-provisioned at organization creation and
/// must never be created device-first (`systemBootstrapRun.ts`).
pub(super) fn ensure_local_org_profile_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SeedContinuityLocalInput<'_>,
    organization_name: &str,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let trimmed = organization_name.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let preferred_local_id = format!("org-profile:{}", input.organization_id);
    let profile_doc_id = derive_stable_document_id(&preferred_local_id);
    let existing =
        if let Some(doc) = find_document_by_server_id(storage, "documents", &profile_doc_id)? {
            doc
        } else {
            let Some(doc) = get_document(storage, "documents", &preferred_local_id)? else {
                return Ok(());
            };
            doc
        };
    let local_id = existing.local_id.clone();
    if matches!(
        existing.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ) {
        return Ok(());
    }
    let rt_seed = effective_runtime_seed(
        input.runtime_peer_seed,
        input.signing_private_key,
        input.writer_user_id,
    );
    let mut rng = SeedDeterministicRng::new(
        input.signing_private_key,
        "org-profile",
        &local_id,
        timestamp_iso,
    );
    let writer = resolve_record_writer(
        storage,
        &mut rng,
        "documents",
        &local_id,
        &rt_seed,
        Some(input.writer_user_id),
    )?;
    let recon = reconstruct_document_from_storage(storage, "documents", &local_id, writer.peer_id)?;
    if recon.checkpoint.is_none() && recon.tail_rows.is_empty() {
        return Ok(());
    }
    let Some(delta_bytes) = prepare_org_profile_rename_delta(&recon.doc, trimmed)? else {
        return Ok(());
    };
    let queued_row =
        build_queued_history_row(&mut rng, None, &local_id, &delta_bytes, timestamp_iso)?;
    let snapshot = export_full_history_snapshot(&recon.doc)?;
    let end_vv = encode_version_vector(&recon.doc);
    let container_id = get_document_projection(storage, &local_id)?.and_then(|p| p.container_id);
    persist_local_org_profile_rename(
        storage,
        &existing,
        input.organization_id,
        container_id.as_deref(),
        &OrgProfilePersistSnapshot {
            doc: &recon.doc,
            snapshot: &snapshot,
            end_vv: &end_vv,
            expected_rev: recon.checkpoint.as_ref().map(|c| c.revision.as_str()),
        },
        &queued_row,
        timestamp_iso,
    )
}

struct OrgProfilePersistSnapshot<'a> {
    doc: &'a loro::LoroDoc,
    snapshot: &'a [u8],
    end_vv: &'a str,
    expected_rev: Option<&'a str>,
}

fn persist_local_org_profile_rename<S: StoragePort + ?Sized>(
    storage: &mut S,
    existing: &tearleads_client::repos::documents::DocumentRecord,
    organization_id: &str,
    container_id: Option<&str>,
    snap: &OrgProfilePersistSnapshot<'_>,
    queued_row: &DocumentHistoryUpdate,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let local_id = existing.local_id.as_str();
    let doc_id_owned = existing.document_id.clone();
    let next_rev = match snap.expected_rev {
        Some(prev) => format!("{prev}+org-name"),
        None => "seed-org-profile".to_owned(),
    };
    run_in_savepoint(storage, "seed_update_local_org_profile", |tx| {
        let saved = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                snapshot: encode_base64(snap.snapshot),
                end_version_vector: snap.end_vv.to_owned(),
                revision: next_rev.clone(),
                updated_at: timestamp_iso.to_owned(),
            },
            snap.expected_rev,
        )?;
        if !saved {
            return Err(RepoError::Conflict(format!(
                "history checkpoint CAS conflict updating local org profile {local_id}"
            )));
        }
        append_history_updates(tx, std::slice::from_ref(queued_row))?;
        let mut next_row = existing.clone();
        snap.end_vv.clone_into(&mut next_row.snapshot_end_version);
        next_row.pending_base_version = Some(snap.end_vv.to_owned());
        timestamp_iso.clone_into(&mut next_row.updated_at);
        upsert_document(tx, &next_row)?;
        let _ = materialize_document_projections(
            tx,
            snap.doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: doc_id_owned.as_deref(),
                container_id,
                organization_id: Some(organization_id),
                icon: None,
                updated_at: timestamp_iso,
            },
        )?;
        Ok(())
    })?;
    Ok(())
}
