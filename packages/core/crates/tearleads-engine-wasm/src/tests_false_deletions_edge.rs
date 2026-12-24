//! Multi-organization starvation resistance, lane-failure gating, and signer-warmup refusals.

use tearleads_client::repos::documents::upsert_document;
use tearleads_client::repos::org_ops::write_org_sync_pause_change;
use tearleads_core::canonical::StringSet;

use super::*;

const EARLIER_ORG: &str = "00000000-2222-4333-8444-555555555555";

fn plant_earlier_org_head(device: &Device) {
    let planted = AccessManifestCheckpoint {
        object_kind: "document".to_owned(),
        organization_id: EARLIER_ORG.to_owned(),
        object_id: DOC_ID.to_owned(),
        epoch: 1,
        manifest_hash: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
            .to_owned(),
        updated_at: NOW.to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut device.storage(), &planted).unwrap();
}

/// An earlier-sorting fake organization that returns 404, 403, or 503 cannot starve
/// checking the user's real organization for the same document.
#[test]
fn an_unsettled_earlier_organization_does_not_starve_the_users_organization() {
    for response in [
        (404, json!({ "error": "no policy" })),
        (403, json!({ "code": "forbidden", "error": "no" })),
        (503, json!({ "error": "busy" })),
    ] {
        let mut device = Device::with_synced_note();
        device.record_deletion(FOREIGN_ORG, false);
        plant_earlier_org_head(&device);
        let _ = device
            .extra_policies
            .insert(EARLIER_ORG.to_owned(), response);

        device.start_and_serve();
        assert_eq!(device.checks(), 2, "{:?}", device.paths());
        assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
        assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
        assert_eq!(device.full_listings(), 1);
        let told = ("organization.accepted".to_owned(), Some(foreign()), 1);
        assert!(
            device.incidents().contains(&told),
            "{:?}",
            device.incidents()
        );
    }
}

/// A paused earlier-sorting organization is skipped so the user's unpaused organization
/// still recovers in the same run without asking the paused one.
#[test]
fn a_paused_earlier_organization_does_not_starve_the_users_organization() {
    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, false);
    plant_earlier_org_head(&device);
    let paused = StringSet::from([EARLIER_ORG.to_owned()]);
    write_org_sync_pause_change(
        &mut device.storage(),
        &paused,
        &[EARLIER_ORG.to_owned()],
        &[],
    )
    .unwrap();

    device.start_and_serve();
    assert_eq!(device.checks(), 1, "{:?}", device.paths());
    assert!(
        !device.paths().iter().any(|path| path.contains(EARLIER_ORG)),
        "{:?}",
        device.paths()
    );
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
    assert_eq!(device.full_listings(), 1);
}

/// When a full-rescan document lane ends with a per-lane failure (`applied: false`),
/// outbound edits stay held until a listing actually applies and restores links.
#[test]
fn a_failed_full_rescan_lane_does_not_enqueue_outbound_syncs() {
    let mut device = Device::with_synced_note();
    device.edit_offline();
    device.record_deletion(FOREIGN_ORG, true);
    device.advertised_update_count = 0;
    device.fail_doc_lane = true;

    device.start_and_serve();
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(device.shown_in(), None, "{:?}", device.paths());
    assert_eq!(device.queued(), 1, "{:?}", device.paths());
    assert!(device.sent_updates().is_empty(), "{:?}", device.paths());
}

/// A keying refusal while warming the policy's signer device chain still records a
/// security incident, under the user whose devices they are.
#[test]
fn a_tampered_signer_device_chain_during_founder_read_records_an_incident() {
    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, false);
    device.policy.1 = policy_of(ORG_ID, &device.stranger);
    device.tamper_stranger_devices = true;

    device.start_and_serve();
    assert_eq!(device.deleted_in(), Some(foreign()), "{:?}", device.paths());
    let expected = ("container.recipient.verify".to_owned(), None, 1);
    assert_eq!(device.incidents(), [expected]);
    let found = list_security_incidents(&mut device.storage(), 10).unwrap();
    let about = Vec::from_iter(found.iter().map(|it| it.object_id.as_deref()));
    assert_eq!(about, [Some(STRANGER)]);
}

/// If a third server-planted organization holds a lower-rowid checkpoint than the
/// user's real organization, taking back the false deletion clears that third
/// checkpoint too so `hold_document` does not permanently refuse syncing the note.
#[test]
fn a_lower_rowid_planted_third_org_checkpoint_is_cleared_on_reversal() {
    let mut device = Device::with_synced_note();
    let verified = device.checkpoint(ORG_ID).unwrap();
    device.edit_offline();
    delete_access_manifest_checkpoint(&mut device.storage(), "document", ORG_ID, DOC_ID).unwrap();
    // Insert the planted third org FIRST so it gets a strictly lower rowid than ORG_ID.
    plant_earlier_org_head(&device);
    let _ = advance_access_manifest_checkpoint(&mut device.storage(), &verified).unwrap();
    device.record_deletion(FOREIGN_ORG, true);
    let _ = device.extra_policies.insert(
        EARLIER_ORG.to_owned(),
        (404, json!({ "error": "no policy" })),
    );

    device.start_and_serve();
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(device.checkpoint(EARLIER_ORG), None);
    assert_eq!(device.checkpoint(FOREIGN_ORG), None);
    assert_eq!(device.checkpoint(ORG_ID), Some(verified));
    assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
    assert_eq!(device.queued(), 0, "{:?}", device.paths());
    assert_eq!(device.sent_updates().len(), 1, "{:?}", device.paths());
}

fn seed_paused_metadata_contradiction(device: &Device, meta_doc: &str) {
    let mut storage = device.storage();
    let mut meta_row = get_document(&mut storage, "documents", NOTE)
        .unwrap()
        .unwrap();
    "container-metadata".clone_into(&mut meta_row.app_kind);
    CTR_ID.clone_into(&mut meta_row.local_id);
    meta_row.document_id = Some(meta_doc.to_owned());
    "1:0".clone_into(&mut meta_row.snapshot_end_version);
    upsert_document(&mut storage, &meta_row).unwrap();
    for (org_id, hash) in [
        (EARLIER_ORG, "d".repeat(64)),
        (ORG_ID, "c".repeat(64)),
        (FOREIGN_ORG, FORGED_HEAD.to_owned()),
    ] {
        let cp = AccessManifestCheckpoint {
            object_kind: "document".to_owned(),
            organization_id: org_id.to_owned(),
            object_id: meta_doc.to_owned(),
            epoch: 1,
            manifest_hash: hash,
            updated_at: NOW.to_owned(),
        };
        let _ = advance_access_manifest_checkpoint(&mut storage, &cp).unwrap();
    }
    let deletion = DocumentPurgeCheckpoint {
        document_id: meta_doc.to_owned(),
        organization_id: FOREIGN_ORG.to_owned(),
        document_manifest_hash: FORGED_HEAD.to_owned(),
        purge_event_hash: FORGED_EVENT.to_owned(),
        updated_at: NOW.to_owned(),
    };
    let _ = record_document_purge_checkpoint(&mut storage, &deletion).unwrap();
    let paused = StringSet::from([EARLIER_ORG.to_owned()]);
    write_org_sync_pause_change(&mut storage, &paused, &[EARLIER_ORG.to_owned()], &[]).unwrap();
}

/// A contradicted purge on a folder's metadata document skips paused candidate orgs
/// and, whether an unpaused candidate ends `Unsettled` or `Kept` while another is
/// paused, parks the `MetadataDocumentSync` lane so unpausing reverses and resyncs it.
#[test]
fn a_metadata_document_sync_respects_paused_and_unsettled_orgs() {
    let meta_doc = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    for is_kept in [false, true] {
        let mut device = Device::with_synced_note();
        let _ = device.call(
            "upsertContainer",
            &json!({
                "id": CTR_ID, "organizationId": ORG_ID, "parentId": null, "displayName": "Folder",
                "effectiveAccessLevel": "admin", "serverCreatedAt": NOW,
                "metadataDocumentId": meta_doc,
            }),
        );
        // Seed a hydrated metadata row so post-reversal sync depends on
        // parking and re-queuing `MetadataDocumentSync`, not unhydrated scan.
        seed_paused_metadata_contradiction(&device, meta_doc);

        device.policy = if is_kept {
            (200, policy_of(ORG_ID, &device.stranger))
        } else {
            (404, json!({ "error": "no policy" }))
        };
        let _ = device.extra_policies.insert(
            EARLIER_ORG.to_owned(),
            (200, policy_of(EARLIER_ORG, &device.actor)),
        );
        device.start();
        let sync = device.state.sync.as_mut().unwrap();
        sync.engine.drop_document_lanes(meta_doc, Some(meta_doc));
        sync.engine
            .request_metadata_document_sync(CTR_ID.to_owned(), meta_doc.to_owned());
        device.serve();
        assert_eq!(device.checks(), 1, "is_kept={is_kept} {:?}", device.paths());
        assert!(
            !device.paths().iter().any(|p| p.contains(EARLIER_ORG)),
            "paused org must not be queried: {:?}",
            device.paths()
        );
        assert!(
            get_document_purge_checkpoint(&mut device.storage(), meta_doc)
                .unwrap()
                .is_some()
        );

        // Unpausing EARLIER_ORG must replay the parked MetadataDocumentSync lane,
        // reverse the purge, and re-queue the metadata sync itself.
        device.asked.clear();
        device
            .state
            .sync
            .as_mut()
            .unwrap()
            .engine
            .load_organization_pauses(
                StringSet::new(),
                tearleads_core::canonical::StringMap::new(),
            );
        device.serve();
        assert_eq!(device.checks(), 1, "is_kept={is_kept} {:?}", device.paths());
        assert!(
            device.paths().iter().any(|p| p.contains(EARLIER_ORG)),
            "unpausing must replay the parked metadata lane for EARLIER_ORG: {:?}",
            device.paths()
        );
        assert_eq!(
            get_document_purge_checkpoint(&mut device.storage(), meta_doc).unwrap(),
            None
        );
        assert!(
            device
                .paths()
                .contains(&"/containers/writer-projections/query"),
            "reversed metadata lane must re-sync metadata document (is_kept={is_kept}): {:?}",
            device.paths()
        );
    }
}

/// An account/session-fatal failure (401 or suspended account) stops checking
/// immediately instead of issuing further policy requests for other organizations.
#[test]
fn a_session_or_account_error_stops_checking_other_organizations_immediately() {
    for fatal in [
        (401, json!({ "error": "unauthorized" })),
        (
            403,
            json!({ "code": "account_suspended", "error": "suspended" }),
        ),
    ] {
        let mut device = Device::with_synced_note();
        device.record_deletion(FOREIGN_ORG, false);
        plant_earlier_org_head(&device);
        let _ = device.extra_policies.insert(EARLIER_ORG.to_owned(), fatal);

        device.start_and_serve();
        assert_eq!(device.checks(), 1, "{:?}", device.paths());
        assert!(
            !device.paths().iter().any(|p| p.contains(ORG_ID)),
            "later org must not be queried after session/account error: {:?}",
            device.paths()
        );
        assert_eq!(device.deleted_in(), Some(foreign()));
    }
}

/// When an earlier candidate org ends unsettled (404) and a later org fails with
/// a retryable 503, the backoff retry remembers the unsettled earlier org and only
/// retries the later org.
#[test]
fn an_unsettled_earlier_org_is_not_requeried_when_a_later_org_retries() {
    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, false);
    plant_earlier_org_head(&device);
    let _ = device.extra_policies.insert(
        EARLIER_ORG.to_owned(),
        (404, json!({ "error": "no policy" })),
    );
    let good_policy = std::mem::replace(&mut device.policy, (503, json!({ "error": "busy" })));

    device.start_and_serve();
    assert_eq!(device.checks(), 2, "{:?}", device.paths());
    assert_eq!(device.deleted_in(), Some(foreign()));

    device.policy = good_policy;
    device.wait_and_serve();
    assert_eq!(device.checks(), 3, "{:?}", device.paths());
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
    assert!(
        device
            .invalidated_slices
            .iter()
            .any(|s| s == "system-monitor"),
        "deletion check incident must invalidate system-monitor: {:?}",
        device.invalidated_slices
    );
}

/// A 503 during signer-device warmup on an earlier candidate org must not poison
/// `warmed_users` and break verification of a subsequent candidate org signed by
/// the same user.
#[test]
fn a_failed_signer_warmup_on_an_earlier_org_does_not_poison_a_later_org() {
    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, false);
    plant_earlier_org_head(&device);
    let _ = device.extra_policies.insert(
        EARLIER_ORG.to_owned(),
        (200, policy_of(EARLIER_ORG, &device.stranger)),
    );
    device.policy = (200, policy_of(ORG_ID, &device.stranger));
    // First GET /auth/user-identity/{STRANGER} fails with 503 (during EARLIER_ORG);
    // second succeeds during ORG_ID.
    device.fail_stranger_identity_remaining.set(1);

    device.start_and_serve();
    // ORG_ID must still verify cleanly and settle as organization.undecided without
    // recording a spurious principal.policy.recover refusal.
    let expected = ("organization.undecided".to_owned(), Some(foreign()), 1);
    assert_eq!(device.incidents(), [expected], "{:?}", device.paths());
}

/// If `enqueue_doubtful_deletions` queues a synthetic check for a folder's metadata
/// document and another lane reverses that organization's purges first, admitting the
/// synthetic lane must settle as a no-op instead of syncing a phantom `"documents"` note.
#[test]
fn a_synthetic_check_for_a_reversed_metadata_doc_never_materializes_a_note() {
    let mut device = Device::with_synced_note();
    // Simulate DOC_ID being a container's metadata document with no `"documents"` row,
    // whose purge checkpoint was already cleared by an earlier lane for the same org.
    let _ = delete_document_local_records(&mut device.storage(), "documents", NOTE).unwrap();
    delete_document_projection(&mut device.storage(), NOTE).unwrap();
    let _ = device.call(
        "upsertContainer",
        &json!({
            "id": CTR_ID, "organizationId": ORG_ID, "parentId": null, "displayName": "Folder",
            "effectiveAccessLevel": "admin", "serverCreatedAt": NOW,
            "metadataDocumentId": DOC_ID,
        }),
    );

    device.start();
    let sync = device.state.sync.as_mut().unwrap();
    sync.engine.drop_document_lanes(NOTE, Some(DOC_ID));
    sync.engine
        .request_doubtful_deletion_check(DOC_ID.to_owned());
    device.asked.clear();
    device.serve();
    assert!(
        !device
            .paths()
            .contains(&"/documents/writer-projections/query"),
        "synthetic check whose purge is gone must not fetch document projections: {:?}",
        device.paths()
    );
    assert_eq!(
        get_document(&mut device.storage(), "documents", DOC_ID).unwrap(),
        None,
        "synthetic deletion check must never materialize a phantom note row"
    );
}
