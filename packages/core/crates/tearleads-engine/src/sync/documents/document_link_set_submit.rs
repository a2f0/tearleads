//! Event signing, content-key pin guards, and submission helpers for document
//! link-set mutations (`POST /documents/{id}/link` and `/unlink`).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::documents::find_document_by_server_id;

use super::{DocumentLinkSetOp, DocumentLinkSetOutcome, PreparedLinkSetSubmission};
use crate::sync::SyncError;
use crate::sync::document_write::random_uuid_v4;
use crate::sync::documents::document_link_set_load::VerifiedLinkSetDocument;
use crate::sync::documents::document_link_set_parse::{
    ParsedDocLinkState, ParsedLinkSetRewindBundle, doc_content_key_bundle,
};
use crate::sync::documents::document_stale_heal_support::VerifiedDocWrapTarget;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::held_placements::{VerifiedDocumentHeadRef, store_own_link_set};
use crate::sync::ids::{ContainerId, DocumentId, ManifestHash};
use crate::sync::mutations::author::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
};
use crate::sync::step_recipient_refresh::MutationPorts;
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;
use crate::sync::steps::doc::step_doc_pull_dek::key_pin::{
    RewindAuditTarget, RewindEvidence, audit_pinned_content_key_rewind, cached_projection_lags_pin,
    load_pinned_content_key_bundle, persist_content_key_bundle_if_current_or_newer,
    persist_healed_content_key_bundle, read_bundle_epoch_u32, record_rewind_evidence,
};

pub(super) struct LinkSetEventInput<'a> {
    pub(super) document_id: DocumentId<'a>,
    pub(super) op: DocumentLinkSetOp,
    pub(super) parsed: &'a ParsedDocLinkState<'a>,
    pub(super) target_wrap: &'a VerifiedDocWrapTarget,
    pub(super) auth_hashes: &'a [String],
    pub(super) next_linked_ids: &'a [String],
    pub(super) now_iso: &'a str,
}

pub(super) struct LinkSetPinCheck<'a> {
    pub(super) api_origin: &'a str,
    pub(super) app_kind: &'a str,
    pub(super) document_id: DocumentId<'a>,
    pub(super) doc_from_cache: bool,
    pub(super) now_iso: &'a str,
}

pub(in crate::sync) struct UpdatedDocProjectionInput<'a> {
    pub(in crate::sync) document_id: DocumentId<'a>,
    pub(in crate::sync) target_container_id: ContainerId<'a>,
    pub(in crate::sync) op: DocumentLinkSetOp,
    pub(in crate::sync) next_manifest_hash: ManifestHash<'a>,
    pub(in crate::sync) next_targets: &'a [VerifiedDocWrapTarget],
}

pub(in crate::sync::documents) struct SignedLinkSetEvent {
    pub(in crate::sync::documents) body: Value,
    pub(in crate::sync::documents) signed_event: Value,
    pub(in crate::sync::documents) next_manifest_hash: String,
    pub(in crate::sync::documents) next_manifest_bundle: Value,
}

pub(super) fn sign_link_set_event<R: RngPort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    rng: &mut R,
    input: &LinkSetEventInput<'_>,
    target_dep_hashes: &[String],
    blob_rewraps: Value,
) -> Result<SignedLinkSetEvent, SyncError> {
    let document_id = input.document_id.as_str();
    let event_type = match input.op {
        DocumentLinkSetOp::Link => "document.link",
        DocumentLinkSetOp::Unlink => "document.unlink",
    };
    let mut dep_hashes =
        tearleads_core::canonical::StringSet::from_iter(input.auth_hashes.iter().cloned());
    for mh in target_dep_hashes {
        let _ = dep_hashes.insert(mh.clone());
    }
    let dep_hash_vec: Vec<String> = dep_hashes.into_iter().collect();
    let body = crate::json_obj! {
        "blobRewraps": blob_rewraps,
        "eventType": event_type,
        "containerId": &input.target_wrap.id,
        "containerManifestHash": &input.target_wrap.manifest_hash,
    };
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: input.parsed.org_id,
            event_type,
            previous_manifest_hash: Some(input.parsed.prev_manifest_hash),
            dependency_manifest_hashes: &dep_hash_vec,
            body: &body,
            event_id: &event_id,
            signed_at: input.now_iso,
        },
        exec.author(),
    )?;
    let next_manifest_state = crate::json_obj! {
        "version": 1,
        "documentId": document_id,
        "organizationId": input.parsed.org_id,
        "epoch": input.parsed.prev_manifest_epoch.get().saturating_add(1),
        "previousManifestHash": input.parsed.prev_manifest_hash,
        "eventHash": &signed.event_hash,
        "linkedContainerIds": input.next_linked_ids,
    };
    let derived = derive_document_link_set_manifest_from_state(&next_manifest_state)?;
    let next_manifest_bundle = crate::json_obj! {
        "event": crate::json_obj! {
            "body": &body,
            "event": &signed.event,
            "eventHash": &signed.event_hash,
        },
        "manifest": derived.manifest,
        "manifestHash": &derived.manifest_hash,
        "state": derived.state,
    };
    Ok(SignedLinkSetEvent {
        body,
        signed_event: signed.event,
        next_manifest_hash: derived.manifest_hash,
        next_manifest_bundle,
    })
}

/// Checks local content-key epoch invariants before preparing a link-set mutation.
/// Returns `Ok(true)` when a cached projection lags behind the local epoch and
/// should be refetched live before mutating or auditing a rewind.
pub(super) fn check_link_set_pin_before_submit<S: StoragePort + ?Sized>(
    storage: &mut S,
    check: &LinkSetPinCheck<'_>,
    doc_projection: &VerifiedLinkSetDocument,
    rewind_audited: &mut bool,
) -> Result<bool, SyncError> {
    let document_id = check.document_id.as_str();
    let Some(doc) = find_document_by_server_id(storage, check.app_kind, document_id)? else {
        return Ok(false);
    };
    let doc_head = VerifiedDocumentHeadRef::from_verified(doc_projection.as_raw());
    if check.doc_from_cache {
        return cached_projection_lags_pin(storage, check.app_kind, &doc.local_id, doc_head);
    }
    if !*rewind_audited
        && audit_pinned_content_key_rewind(
            storage,
            &RewindAuditTarget {
                api_origin: check.api_origin,
                app_kind: check.app_kind,
                local_id: &doc.local_id,
                document_id,
                doc_head,
                now_iso: check.now_iso,
            },
            None,
        )?
        .is_some()
    {
        *rewind_audited = true;
    }
    Ok(false)
}

fn find_link_set_doc_bundle<'a, S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
    primed_projection: &'a VerifiedLinkSetDocument,
) -> Result<Option<(String, &'a Value)>, SyncError> {
    let Some(bundle) = doc_content_key_bundle(primed_projection.as_raw()) else {
        return Ok(None);
    };
    let Some(doc) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(None);
    };
    Ok(Some((doc.local_id, bundle)))
}

/// Durably records `document.content_key_rewind` outside rolled-back replay
/// savepoints before an outgoing rotating `POST /documents/{id}/link` or
/// `/unlink` leaves the device, so even a dropped HTTP response cannot hide a
/// confirmed server epoch rewind. Deduplicates by evidence-hash incident ID
/// with `audit_pinned_content_key_rewind` if the request later commits.
///
/// # Errors
/// Returns [`SyncError`] if SQLite lookup or incident persistence fails.
pub fn record_link_set_rewind_for_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    app_kind: &str,
    document_id: &str,
    bundle: ParsedLinkSetRewindBundle<'_>,
    now_iso: &str,
) -> Result<(), SyncError> {
    let Some(doc) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(());
    };
    let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, &doc.local_id)? else {
        return Ok(());
    };
    let Some(pinned_epoch) = read_bundle_epoch_u32(&stored) else {
        return Ok(());
    };
    if pinned_epoch > bundle.server_epoch {
        record_rewind_evidence(
            storage,
            &RewindEvidence {
                api_origin,
                document_id,
                organization_id: bundle.org_id.map(str::to_owned),
                expected_epoch: pinned_epoch,
                server_epoch: bundle.server_epoch,
                server_comm: bundle.prev_commitment,
                now_iso,
            },
        )?;
    }
    Ok(())
}

pub(super) fn commit_link_set_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
    primed_projection: &VerifiedLinkSetDocument,
    rotated: bool,
) -> Result<(), SyncError> {
    let Some((local_id, bundle)) =
        find_link_set_doc_bundle(storage, app_kind, document_id, primed_projection)?
    else {
        return Ok(());
    };
    let bundle_wire = ContentKeyBundleWire::from_wire(bundle);
    if rotated {
        persist_healed_content_key_bundle(storage, app_kind, &local_id, bundle_wire)
    } else {
        let _ = persist_content_key_bundle_if_current_or_newer(
            storage,
            app_kind,
            &local_id,
            bundle_wire,
        )?;
        Ok(())
    }
}

pub(super) fn post_and_commit_link_set<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    path: &str,
    document_id: &str,
    sub: PreparedLinkSetSubmission,
    now_iso: &str,
) -> Result<DocumentLinkSetOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let app_kind = ports.exec.default_app_kind().to_owned();
    let _ = ports
        .client
        .post_json_verified(ports.storage, path, Some(&sub.req_body), true)?;
    store_own_link_set(
        ports.storage,
        &app_kind,
        document_id,
        &sub.next_linked_ids,
        VerifiedDocumentHeadRef::from_verified(sub.primed_projection.as_raw()),
        now_iso,
    )?;
    commit_link_set_pin(
        ports.storage,
        &app_kind,
        document_id,
        &sub.primed_projection,
        sub.rotated,
    )?;
    // A read that is on its way can bring the head from before, which is no rollback.
    ports.exec.note_trust_commit();
    ports
        .exec
        .prime_verified_doc_projection(document_id.to_owned(), sub.primed_projection.into_value());
    Ok(DocumentLinkSetOutcome {
        document_id: document_id.to_owned(),
        linked_container_ids: sub.next_linked_ids,
        manifest_hash: sub.next_manifest_hash,
        content_key_epoch: sub.final_ck_epoch,
        mutated: true,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tearleads_client::repos::incidents::list_security_incidents;

    use super::*;
    use crate::sync::steps::doc::step_doc_pull_dek::key_pin::{
        DOCUMENT_CONTENT_KEY_REWIND_OP, load_pinned_content_key_bundle,
    };
    use crate::test_support::{TempTestDir, open_chacha_db, seed_document_stub};

    fn proj(epoch: u32, comm: &str) -> VerifiedLinkSetDocument {
        VerifiedLinkSetDocument::from_verified_for_test(json!({
            "documentManifest": {
                "state": {
                    "organizationId": "org-1",
                    "linkedContainerIds": ["c-1"],
                }
            },
            "contentKeyBundle": {
                "contentKeyEpoch": epoch,
                "contentKeyCommitment": comm,
            },
        }))
    }

    #[test]
    fn link_set_pin_audits_live_rewind_skips_cached_lag_and_commits_rotation() {
        let dir = TempTestDir::new("link-set-pin");
        let mut db = open_chacha_db(&dir, "pin.db", 0x37);
        let origin = "https://api.tearleads.test";
        let now = "2026-04-01T00:09:00.000Z";
        seed_document_stub(&mut db, "documents", "loc-1", "doc-1");

        let initial = proj(2, &"a".repeat(64));
        commit_link_set_pin(&mut db, "documents", "doc-1", &initial, true).unwrap();

        // Writer-verified replacement at the same epoch updates cleanly with 0 incidents
        // and leaves `rewind_audited` false so a later live rewind on retry still audits.
        let replacement = proj(2, &"b".repeat(64));
        let mut rewind_audited = false;
        assert!(
            !check_link_set_pin_before_submit(
                &mut db,
                &super::LinkSetPinCheck {
                    api_origin: origin,
                    app_kind: "documents",
                    document_id: super::DocumentId::new("doc-1"),
                    doc_from_cache: false,
                    now_iso: now,
                },
                &replacement,
                &mut rewind_audited,
            )
            .unwrap()
        );
        assert!(!rewind_audited);
        commit_link_set_pin(&mut db, "documents", "doc-1", &replacement, false).unwrap();
        assert_eq!(
            load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
            Some(replacement.as_raw()["contentKeyBundle"].clone())
        );
        assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);

        // Cached lower-epoch projection triggers a live refetch without false audit.
        let rewound = proj(1, &"1".repeat(64));
        assert!(
            check_link_set_pin_before_submit(
                &mut db,
                &super::LinkSetPinCheck {
                    api_origin: origin,
                    app_kind: "documents",
                    document_id: super::DocumentId::new("doc-1"),
                    doc_from_cache: true,
                    now_iso: now,
                },
                &rewound,
                &mut rewind_audited,
            )
            .unwrap()
        );
        assert!(!rewind_audited);
        assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);

        // Reusing the same `rewind_audited` flag after the clean live epoch-2 check
        // still audits a subsequent live rewound projection (`document.content_key_rewind`).
        assert!(
            !check_link_set_pin_before_submit(
                &mut db,
                &super::LinkSetPinCheck {
                    api_origin: origin,
                    app_kind: "documents",
                    document_id: super::DocumentId::new("doc-1"),
                    doc_from_cache: false,
                    now_iso: now,
                },
                &rewound,
                &mut rewind_audited,
            )
            .unwrap()
        );
        assert!(rewind_audited);
        let rotated_2 = proj(2, &"c".repeat(64));
        commit_link_set_pin(&mut db, "documents", "doc-1", &rotated_2, true).unwrap();
        assert_eq!(
            load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
            Some(rotated_2.as_raw()["contentKeyBundle"].clone())
        );
        let incidents = list_security_incidents(&mut db, 10).unwrap();
        assert_eq!(incidents.len(), 1);
        assert_eq!(incidents[0].code, "rollback");
        assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);
    }
}
