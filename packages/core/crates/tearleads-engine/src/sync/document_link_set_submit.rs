//! Event signing, content-key pin guards, and submission helpers for document
//! link-set mutations (`POST /documents/{id}/link` and `/unlink`).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_client::repos::{RepoError, run_in_savepoint};

use super::{DocumentLinkSetOp, DocumentLinkSetOutcome, PreparedLinkSetSubmission};
use crate::sync::SyncError;
use crate::sync::document_link_set_bundle::ParsedDocLinkState;
use crate::sync::document_stale_heal_support::VerifiedDocWrapTarget;
use crate::sync::document_write::random_uuid_v4;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::held_placements::store_own_link_set;
use crate::sync::mutations::author::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
};
use crate::sync::step_doc_pull_dek::key_pin::{
    assert_push_bundle_matches_pin, audit_pinned_content_key_rewind,
    cached_projection_needs_live_pin_check, persist_content_key_bundle_if_newer,
    persist_healed_content_key_bundle, read_bundle_epoch_u32,
    reconcile_pending_self_authored_bundle, record_pending_marker_inner,
    record_pending_self_authored_bundle, record_rewind_evidence,
};
use crate::sync::step_recipient_refresh::MutationPorts;

#[allow(clippy::too_many_arguments)]
pub(super) fn sign_link_set_event<R: RngPort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    rng: &mut R,
    document_id: &str,
    op: DocumentLinkSetOp,
    parsed: &ParsedDocLinkState<'_>,
    target_wrap: &VerifiedDocWrapTarget,
    target_path_refs: &[Value],
    auth_hashes: &[String],
    blob_rewraps: &[Value],
    next_linked_ids: &[String],
    now_iso: &str,
) -> Result<(Value, Value, String, Value), SyncError> {
    let event_type = match op {
        DocumentLinkSetOp::Link => "document.link",
        DocumentLinkSetOp::Unlink => "document.unlink",
    };
    let mut dep_hashes =
        tearleads_core::canonical::StringSet::from_iter(auth_hashes.iter().cloned());
    for r in target_path_refs {
        if let Some(mh) = r.get("manifestHash").and_then(Value::as_str) {
            dep_hashes.insert(mh.to_owned());
        }
    }
    let dep_hash_vec: Vec<String> = dep_hashes.into_iter().collect();
    let body = crate::json_obj! {
        "blobRewraps": blob_rewraps,
        "eventType": event_type,
        "containerId": &target_wrap.id,
        "containerManifestHash": &target_wrap.manifest_hash,
    };
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: &parsed.org_id,
            event_type,
            previous_manifest_hash: Some(parsed.prev_manifest_hash),
            dependency_manifest_hashes: &dep_hash_vec,
            body: &body,
            event_id: &event_id,
            signed_at: now_iso,
        },
        exec.author(),
    )?;
    let next_manifest_state = crate::json_obj! {
        "version": 1,
        "documentId": document_id,
        "organizationId": &parsed.org_id,
        "epoch": parsed.prev_epoch_u64.saturating_add(1),
        "previousManifestHash": parsed.prev_manifest_hash,
        "eventHash": &signed.event_hash,
        "linkedContainerIds": next_linked_ids,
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
    Ok((
        body,
        signed.event,
        derived.manifest_hash,
        next_manifest_bundle,
    ))
}

/// Promotes a pending self-authored bundle on a live link-set projection even
/// when the retry turns out to be idempotent.
pub(super) fn reconcile_link_set_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
    doc_projection: &Value,
) -> Result<(), SyncError> {
    let Some(doc) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(());
    };
    let _ =
        reconcile_pending_self_authored_bundle(storage, app_kind, &doc.local_id, doc_projection)?;
    Ok(())
}

/// Checks local content-key pin invariants before preparing a link-set mutation.
/// Returns `Ok(true)` when a cached projection conflicts with or lags the pin
/// and the caller should refetch live from the server before mutating/refusing.
#[allow(clippy::too_many_arguments)]
pub(super) fn check_link_set_pin_before_submit<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    app_kind: &str,
    document_id: &str,
    doc_projection: &Value,
    doc_from_cache: bool,
    rewind_audited: &mut bool,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let Some(doc) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(false);
    };
    if doc_from_cache {
        return cached_projection_needs_live_pin_check(
            storage,
            app_kind,
            &doc.local_id,
            doc_projection,
        );
    }
    if !*rewind_audited {
        audit_pinned_content_key_rewind(
            storage,
            api_origin,
            app_kind,
            &doc.local_id,
            document_id,
            doc_projection,
            now_iso,
        )?;
        *rewind_audited = true;
    }
    assert_push_bundle_matches_pin(
        storage,
        api_origin,
        app_kind,
        &doc.local_id,
        document_id,
        doc_projection,
        now_iso,
    )?;
    Ok(false)
}

fn find_link_set_doc_bundle<'a, S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
    primed_projection: &'a Value,
) -> Result<Option<(String, &'a Value)>, SyncError> {
    let Some(bundle) = primed_projection.get("contentKeyBundle") else {
        return Ok(None);
    };
    let Some(doc) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(None);
    };
    Ok(Some((doc.local_id, bundle)))
}

/// Durably marks an outgoing rotating link-set bundle as pending self-authored
/// by server `document_id` outside rolled-back replay savepoints, and records
/// `document.content_key_rewind` atomically in one savepoint when the rotation
/// heals a rewound epoch.
///
/// # Errors
/// Returns [`SyncError`] if SQLite lookup, pin update, or incident write fails.
pub fn record_link_set_pending_pin_for_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    app_kind: &str,
    document_id: &str,
    bundle: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    let mut inner_err: Option<SyncError> = None;
    let res = run_in_savepoint(storage, "link_set_pending_pin", |tx| {
        let Some(doc) = find_document_by_server_id(tx, app_kind, document_id)? else {
            return Ok(());
        };
        let marker = match record_pending_marker_inner(tx, app_kind, &doc.local_id, bundle) {
            Ok(m) => m,
            Err(err) => {
                inner_err = Some(err);
                return Err(RepoError::invalid_input("pending pin write failed"));
            }
        };
        if let Some((pinned_epoch, is_first_for_epoch)) = marker
            && is_first_for_epoch
            && let Some(server_epoch) = bundle
                .pointer("/predecessorBridge/predecessorEpoch")
                .and_then(Value::as_u64)
                .and_then(|e| u32::try_from(e).ok())
                .filter(|&e| e >= 1)
                .or_else(|| {
                    read_bundle_epoch_u32(bundle)
                        .and_then(|ep| ep.checked_sub(1))
                        .filter(|&ep| ep >= 1)
                })
        {
            let org_id = bundle
                .pointer("/signedBundle/organizationId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let prev_comm = bundle
                .pointer("/predecessorBridge/predecessorCommitment")
                .and_then(Value::as_str);
            record_rewind_evidence(
                tx,
                api_origin,
                document_id,
                org_id,
                pinned_epoch,
                server_epoch,
                prev_comm,
                now_iso,
            )?;
        }
        Ok(())
    });
    if let Some(err) = inner_err {
        return Err(err);
    }
    res?;
    Ok(())
}

pub(super) fn record_link_set_pending_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
    primed_projection: &Value,
    rotated: bool,
) -> Result<(), SyncError> {
    if !rotated {
        return Ok(());
    }
    let Some((local_id, bundle)) =
        find_link_set_doc_bundle(storage, app_kind, document_id, primed_projection)?
    else {
        return Ok(());
    };
    record_pending_self_authored_bundle(storage, app_kind, &local_id, bundle)
}

pub(super) fn commit_link_set_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    document_id: &str,
    primed_projection: &Value,
    rotated: bool,
) -> Result<(), SyncError> {
    let Some((local_id, bundle)) =
        find_link_set_doc_bundle(storage, app_kind, document_id, primed_projection)?
    else {
        return Ok(());
    };
    if rotated {
        persist_healed_content_key_bundle(storage, app_kind, &local_id, bundle)
    } else {
        let _ = persist_content_key_bundle_if_newer(storage, app_kind, &local_id, bundle)?;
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
    record_link_set_pending_pin(
        ports.storage,
        &app_kind,
        document_id,
        &sub.primed_projection,
        sub.rotated,
    )?;
    let _ = ports.client.post_json(path, Some(&sub.req_body), true)?;
    store_own_link_set(
        ports.storage,
        &app_kind,
        document_id,
        &sub.next_linked_ids,
        &sub.primed_projection,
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
        .prime_verified_doc_projection(document_id.to_owned(), sub.primed_projection);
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
    use crate::sync::step_doc_pull_dek::key_pin::{
        DOCUMENT_CONTENT_KEY_EPOCH_OP, DOCUMENT_CONTENT_KEY_REWIND_OP,
        load_pinned_content_key_bundle,
    };
    use crate::test_support::{TempTestDir, open_chacha_db, seed_document_stub};

    fn proj(epoch: u32, comm: &str) -> Value {
        json!({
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
        })
    }

    #[test]
    fn link_set_pin_guards_conflict_audits_rewind_and_commits_rotation() {
        let dir = TempTestDir::new("link-set-pin");
        let mut db = open_chacha_db(&dir, "pin.db", 0x37);
        let origin = "https://api.tearleads.test";
        let now = "2026-04-01T00:09:00.000Z";
        seed_document_stub(&mut db, "documents", "loc-1", "doc-1");

        let initial = proj(2, &"a".repeat(64));
        commit_link_set_pin(&mut db, "documents", "doc-1", &initial, true).unwrap();

        let conflicting = proj(2, &"b".repeat(64));
        let mut rewind_audited = false;
        assert!(
            check_link_set_pin_before_submit(
                &mut db,
                origin,
                "documents",
                "doc-1",
                &conflicting,
                true,
                &mut rewind_audited,
                now,
            )
            .unwrap()
        );
        assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);

        let err = check_link_set_pin_before_submit(
            &mut db,
            origin,
            "documents",
            "doc-1",
            &conflicting,
            false,
            &mut rewind_audited,
            now,
        )
        .unwrap_err();
        assert!(matches!(err, SyncError::ContentKeyEpochPinConflict(_)));
        assert_eq!(
            list_security_incidents(&mut db, 10).unwrap()[0].operation,
            DOCUMENT_CONTENT_KEY_EPOCH_OP
        );

        let rewound = proj(1, &"1".repeat(64));
        let mut rewind_flag = false;
        // Cached lower-epoch projection triggers a live refetch before rotating.
        assert!(
            check_link_set_pin_before_submit(
                &mut db,
                origin,
                "documents",
                "doc-1",
                &rewound,
                true,
                &mut rewind_flag,
                now,
            )
            .unwrap()
        );
        assert!(!rewind_flag);
        assert!(
            !check_link_set_pin_before_submit(
                &mut db,
                origin,
                "documents",
                "doc-1",
                &rewound,
                false,
                &mut rewind_flag,
                now,
            )
            .unwrap()
        );
        assert!(rewind_flag);
        let rotated_2 = proj(2, &"c".repeat(64));
        record_link_set_pending_pin(&mut db, "documents", "doc-1", &rotated_2, true).unwrap();
        reconcile_link_set_pin(&mut db, "documents", "doc-1", &rotated_2).unwrap();
        assert_eq!(
            load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
            Some(rotated_2["contentKeyBundle"].clone())
        );

        assert_push_bundle_matches_pin(
            &mut db,
            origin,
            "documents",
            "loc-1",
            "doc-1",
            &rotated_2,
            now,
        )
        .unwrap();
        let incidents = list_security_incidents(&mut db, 10).unwrap();
        assert_eq!(incidents.len(), 2);
        assert!(
            incidents
                .iter()
                .any(|i| i.operation == DOCUMENT_CONTENT_KEY_REWIND_OP)
        );
    }
}
