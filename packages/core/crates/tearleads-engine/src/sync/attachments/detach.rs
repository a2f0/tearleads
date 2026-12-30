//! Removed attachment slot detach reconciliation driven by
//! `tearleads_client::subsystems::documents::transition_removed_slot_detach`
//! (`AttachmentRemovedSlotDetach.tla`).

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::subsystems::documents::{
    RemovedSlotDetachEvent, RemovedSlotDetachState, RemovedSlotSightingWrite,
    transition_removed_slot_detach,
};
use tearleads_core::canonical::StringMap;

use super::super::SyncError;
use super::super::document_write::random_uuid_v4;
use super::super::http::SyncHttpClient;
use super::super::ids::DocumentId;
use super::sign::{
    AttachmentEventSignInput, AttachmentEventSigner, sign_blob_attachment_detach_event,
};
use super::upload::{AttachmentAccessMaterial, MAX_ACCESS_STATE_REFRESHES};
use super::wire_http::{list_document_attachments, post_blob_attachment_detach};
use super::wire_types::{
    BlobAttachmentSummaryWire, is_attachment_access_state_stale, is_attachment_document_changed,
};

/// Outcome of reconciling removed attachment slots against server bindings.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DetachReconcileReport {
    /// Slot IDs whose server bindings were detached or already absent (settled).
    pub settled_slot_ids: Vec<String>,
    /// Slot IDs whose detach was refused with `409 attachment_document_changed` (need pull).
    pub document_changed_slot_ids: Vec<String>,
    /// Durable sighting writes requested by `transition_removed_slot_detach`.
    pub sighting_writes: Vec<(String, RemovedSlotSightingWrite)>,
}

/// Context parameters for [`reconcile_removed_attachment_slots`].
pub struct DetachReconcileInput<'a> {
    /// Server document identifier whose removed attachment slots are being detached.
    pub document_id: DocumentId<'a>,
    /// Current Loro document version vector string.
    pub document_version_vector: &'a str,
    /// Optional sendable `processedThroughUpdateId` cursor.
    pub processed_through_update_id: Option<&'a str>,
    /// Author ML-DSA-87 signer.
    pub signer: &'a AttachmentEventSigner<'a>,
    /// Initial verified document access material.
    pub initial_access: AttachmentAccessMaterial,
    /// Current ISO-8601 timestamp.
    pub now_iso: &'a str,
}

impl<'a> DetachReconcileInput<'a> {
    /// Builds a [`DetachReconcileInput`] for removed-slot detach reconciliation.
    #[must_use]
    pub fn new(
        document_id: DocumentId<'a>,
        document_version_vector: &'a str,
        processed_through_update_id: Option<&'a str>,
        signer: &'a AttachmentEventSigner<'a>,
        initial_access: AttachmentAccessMaterial,
        now_iso: &'a str,
    ) -> Self {
        Self {
            document_id,
            document_version_vector,
            processed_through_update_id,
            signer,
            initial_access,
            now_iso,
        }
    }
}

impl std::fmt::Debug for DetachReconcileInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DetachReconcileInput")
            .field("document_id", &self.document_id)
            .field("document_version_vector", &self.document_version_vector)
            .field(
                "processed_through_update_id",
                &self.processed_through_update_id,
            )
            .field("signer", &self.signer)
            .field("initial_access", &self.initial_access)
            .field("now_iso", &self.now_iso)
            .finish()
    }
}

/// Reconciles removed attachment slots driven by
/// [`transition_removed_slot_detach`] (`AttachmentRemovedSlotDetach.tla`),
/// matching TypeScript `detachDocumentAttachment` parity (a detach only
/// relinquishes an already-removed slot's server binding for `(document_id,
/// slot_id)` under the caller's verified `documentManifestHash` and version).
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure (other than `409 attachment_document_changed`
/// or retryable `409 attachment_access_state_stale`) or signing error.
pub fn reconcile_removed_attachment_slots<S, H, K, R, FAccess>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    input: DetachReconcileInput<'_>,
    slot_states: &mut StringMap<RemovedSlotDetachState>,
    mut refresh_access: FAccess,
) -> Result<DetachReconcileReport, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    FAccess: FnMut(&mut SyncHttpClient<'_, H, K>) -> Result<AttachmentAccessMaterial, SyncError>,
{
    let DetachReconcileInput {
        document_id,
        document_version_vector,
        processed_through_update_id,
        signer,
        initial_access: mut access,
        now_iso,
    } = input;
    let active_bindings = list_document_attachments(storage, client, document_id.as_str())?;
    let active_by_slot = tearleads_core::canonical::StringMap::from_pairs(
        active_bindings.iter().map(|b| (b.slot_id.clone(), b)),
    );
    let mut report = DetachReconcileReport::default();
    let mut staged_states = slot_states.clone();
    let slot_ids: Vec<String> = staged_states.keys().cloned().collect();
    let initial_org = access.organization_id.clone();

    for slot_id in slot_ids {
        let Some(cur_state) = staged_states.get(&slot_id).cloned() else {
            continue;
        };
        if cur_state == RemovedSlotDetachState::None {
            continue;
        }
        let Some(&binding) = active_by_slot.get(slot_id.as_str()) else {
            let (next, write, _) =
                transition_removed_slot_detach(cur_state, RemovedSlotDetachEvent::Settled);
            staged_states.insert(slot_id.clone(), next);
            report.sighting_writes.push((slot_id.clone(), write));
            report.settled_slot_ids.push(slot_id);
            continue;
        };
        if let RemovedSlotDetachState::Refused {
            ref binding_id,
            ref version_vector,
        } = cur_state
            && binding_id == &binding.binding_id
            && version_vector == document_version_vector
        {
            continue;
        }
        let ctx = DetachBindingContext {
            document_id,
            slot_id: &slot_id,
            binding,
            document_version_vector,
            processed_through_update_id,
            signer,
            initial_org: &initial_org,
            now_iso,
        };
        match try_detach_one_binding(storage, client, rng, &ctx, &mut access, &mut refresh_access)?
        {
            SingleDetachResult::Detached => {
                let (next, write, _) =
                    transition_removed_slot_detach(cur_state, RemovedSlotDetachEvent::Settled);
                staged_states.insert(slot_id.clone(), next);
                report.sighting_writes.push((slot_id.clone(), write));
                report.settled_slot_ids.push(slot_id);
            }
            SingleDetachResult::DocumentChanged => {
                let (next, write, _) = transition_removed_slot_detach(
                    cur_state,
                    RemovedSlotDetachEvent::DetachRefused {
                        binding_id: binding.binding_id.clone(),
                        version_vector: document_version_vector.to_owned(),
                    },
                );
                staged_states.insert(slot_id.clone(), next);
                report.sighting_writes.push((slot_id.clone(), write));
                report.document_changed_slot_ids.push(slot_id);
            }
        }
    }
    *slot_states = staged_states;
    Ok(report)
}

enum SingleDetachResult {
    Detached,
    DocumentChanged,
}

struct DetachBindingContext<'a> {
    document_id: DocumentId<'a>,
    slot_id: &'a str,
    binding: &'a BlobAttachmentSummaryWire,
    document_version_vector: &'a str,
    processed_through_update_id: Option<&'a str>,
    signer: &'a AttachmentEventSigner<'a>,
    initial_org: &'a str,
    now_iso: &'a str,
}

fn try_detach_one_binding<S, H, K, R, FAccess>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    ctx: &DetachBindingContext<'_>,
    access: &mut AttachmentAccessMaterial,
    refresh_access: &mut FAccess,
) -> Result<SingleDetachResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    FAccess: FnMut(&mut SyncHttpClient<'_, H, K>) -> Result<AttachmentAccessMaterial, SyncError>,
{
    for access_refreshes in 0..=MAX_ACCESS_STATE_REFRESHES {
        if access.organization_id != ctx.initial_org {
            return Err(SyncError::crypto(
                "detach document organization changed across projection refresh",
            ));
        }
        let event_id = random_uuid_v4(rng)?;
        let signed_ev = sign_blob_attachment_detach_event(
            rng,
            ctx.signer,
            &AttachmentEventSignInput {
                event_id: &event_id,
                organization_id: &access.organization_id,
                binding_id: &ctx.binding.binding_id,
                blob_id: &ctx.binding.blob_id,
                document_id: ctx.document_id.as_str(),
                slot_id: ctx.slot_id,
                document_manifest_hash: &access.document_manifest_hash,
                authorizing_container_manifest_hashes: &access
                    .authorizing_container_manifest_hashes,
                signed_at: ctx.now_iso,
            },
        )?;
        let mut req_map = Map::new();
        req_map.insert("event".to_owned(), signed_ev.event_json);
        req_map.insert("body".to_owned(), signed_ev.body_json);
        req_map.insert(
            "authorizingContainerPathRefs".to_owned(),
            access.authorizing_container_path_refs.clone(),
        );
        req_map.insert(
            "documentVersionVector".to_owned(),
            Value::String(ctx.document_version_vector.to_owned()),
        );
        if let Some(cursor) = ctx.processed_through_update_id {
            req_map.insert(
                "processedThroughUpdateId".to_owned(),
                Value::String(cursor.to_owned()),
            );
        }
        match post_blob_attachment_detach(
            storage,
            client,
            &ctx.binding.blob_id,
            &ctx.binding.binding_id,
            ctx.document_id.as_str(),
            ctx.slot_id,
            &Value::Object(req_map),
        ) {
            Ok(_) => return Ok(SingleDetachResult::Detached),
            Err(ref err) if is_attachment_document_changed(err) => {
                return Ok(SingleDetachResult::DocumentChanged);
            }
            Err(ref err)
                if is_attachment_access_state_stale(err)
                    && access_refreshes < MAX_ACCESS_STATE_REFRESHES =>
            {
                *access = refresh_access(client)?;
            }
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::protocol("unreachable detach retry loop end"))
}
