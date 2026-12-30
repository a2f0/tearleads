//! What must not be taken back, what must not be lost, and answers that do not come.

use std::cell::{Cell, RefCell};
use tearleads_core::canonical::StringSet;

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_client::repos::documents::DocumentRecord;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::org_ops::write_org_sync_pause_change;
use tearleads_engine::sync::crypto_records::decrypt_document_loro_update;

use super::*;
use crate::test_host::FaultySqlHost;

impl Device {
    fn copy(&self) -> Option<DocumentRecord> {
        get_document(&mut self.storage(), "documents", NOTE).unwrap()
    }

    pub(super) fn queued(&self) -> usize {
        let found = list_queued_history_updates(&mut self.storage(), "documents", NOTE);
        found.unwrap().len()
    }

    pub(super) fn sent_updates(&self) -> Vec<&Value> {
        let lists = self.asked.iter().map(|(_, body)| &body["outgoingUpdates"]);
        lists.filter_map(Value::as_array).flatten().collect()
    }

    /// The own identity as a device has it on which the user never signed in.
    fn know_own_key_from_the_server_only(&self) {
        let sql = r#"DELETE FROM "trusted_user_identity_pins""#.to_owned();
        let bindings = Vec::new();
        let _ = self.storage().exec(&SqlQuery { sql, bindings }).unwrap();
        pin_identity(&self.host, &self.actor, IdentityPinProvenance::Observed);
    }

    /// The next timer of the sync, once its pause is over.
    pub(super) fn wait_and_serve(&mut self) {
        self.host.advance_ms(120_000);
        self.serve();
    }
}

/// What a start pays if no deletion is in doubt: one query, also with a true deletion.
#[test]
fn a_start_looks_for_a_contradiction_with_one_query() {
    for is_deleted in [false, true] {
        let device = Device::with_synced_note();
        if is_deleted {
            device.record_deletion(ORG_ID, false);
        }
        let mut state = start_authed_engine(&device.host, &device.actor, true);
        let host = FaultySqlHost {
            inner: device.host,
            fail_matching: Cell::new(None),
            statements: RefCell::new(Vec::new()),
            locks_per_statement: Cell::new(false),
        };
        let closed = json!({ "method": "syncOnWsClose", "params": { "code": 1006 } });
        let request = serde_json::to_vec(&closed).unwrap();
        let _ = crate::commands::dispatch_engine_command_with_state(&host, &mut state, &request);
        let statements = host.statements.borrow();
        let is_asked = |sql: &&String| sql.contains("document_purge_checkpoints");
        assert_eq!(
            statements.iter().filter(is_asked).count(),
            1,
            "{statements:?}"
        );
    }
}

/// Planted before: the server had this device verify a head in its own organization,
/// and the true deletion came later. The row alone looks like the other case.
#[test]
fn a_true_deletion_stays_if_the_other_organization_is_made_up() {
    let mut device = Device::with_synced_note();
    device.record_deletion(ORG_ID, false);
    let mut storage = device.storage();
    let planted = AccessManifestCheckpoint {
        object_kind: "document".to_owned(),
        organization_id: FOREIGN_ORG.to_owned(),
        object_id: DOC_ID.to_owned(),
        epoch: 1,
        manifest_hash: FORGED_HEAD.to_owned(),
        updated_at: NOW.to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut storage, &planted).unwrap();
    device.policy.1 = policy_of(FOREIGN_ORG, &device.stranger);

    device.start_and_serve();
    assert_eq!(device.checks(), 1, "{:?}", device.paths());
    assert_eq!(device.deleted_in().as_deref(), Some(ORG_ID));
    assert_eq!((device.shown_in(), device.full_listings()), (None, 0));
    let told = (
        "organization.undecided".to_owned(),
        Some(ORG_ID.to_owned()),
        1,
    );
    assert_eq!(device.incidents(), [told]);

    // The answer is verified, so nobody is asked again.
    device.asked.clear();
    device.start_and_serve();
    assert_eq!(device.checks(), 0, "{:?}", device.paths());
    assert_eq!(device.incidents().len(), 1);
}

/// A shared note: somebody else founded the organization that it is really in.
#[test]
fn a_deletion_in_an_organization_of_somebody_else_is_only_reported() {
    let mut device = Device::with_synced_note();
    device.edit_offline();
    device.record_deletion(FOREIGN_ORG, true);
    device.policy.1 = policy_of(ORG_ID, &device.stranger);
    device.start_and_serve();
    assert_eq!(device.deleted_in(), Some(foreign()));
    assert_eq!((device.queued(), device.sent_updates().len()), (1, 0));
    let told = ("organization.undecided".to_owned(), Some(foreign()), 1);
    assert_eq!(device.incidents(), [told]);
}

/// Neither a refusal nor an answer that proves nothing changes the record, and the
/// next start asks once more.
#[test]
fn an_answer_that_proves_nothing_changes_nothing() {
    for label in [
        "refused",
        "unknown",
        "of another organization",
        "signed by a stranger",
        "no own key",
    ] {
        let mut device = Device::with_synced_note();
        device.edit_offline();
        device.record_deletion(FOREIGN_ORG, true);
        match label {
            "refused" => device.policy = (403, json!({ "code": "forbidden", "error": "no" })),
            "unknown" => device.policy = (404, json!({ "error": "no policy" })),
            "of another organization" => {
                device.policy.1 = policy_of(FOREIGN_ORG, &device.actor);
            }
            "signed by a stranger" => {
                let mut forged = policy_of(ORG_ID, &device.stranger);
                forged["currentState"]["signerUserId"] = json!(USER_ID);
                device.policy.1 = forged;
            }
            _ => device.know_own_key_from_the_server_only(),
        }
        let checks = usize::from(label != "no own key");
        for start in 0..2 {
            device.asked.clear();
            device.start_and_serve();
            assert_eq!(
                device.checks(),
                checks,
                "{label} {start}: {:?}",
                device.paths()
            );
            assert_eq!(device.deleted_in(), Some(foreign()), "{label}");
            assert_eq!(
                (device.queued(), device.sent_updates().len()),
                (1, 0),
                "{label}"
            );
            assert_eq!(device.full_listings(), 0, "{label}");
        }
    }
}

/// The copy is in no folder until the listing is there, and it is never gone.
#[test]
fn an_unsent_edit_goes_to_the_true_organization_only() {
    let mut device = Device::with_synced_note();
    device.edit_offline();
    device.record_deletion(FOREIGN_ORG, true);
    device.start_and_serve();
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    let copy = device.copy().unwrap();
    assert_eq!(copy.sync_failure, DocumentSyncFailure::None);
    let shown = get_document_projection(&mut device.storage(), NOTE)
        .unwrap()
        .unwrap();
    assert_eq!(shown.container_id.as_deref(), Some(CTR_ID));
    assert_eq!(shown.organization_id.as_deref(), Some(ORG_ID));
    assert_eq!(device.queued(), 0, "{:?}", device.paths());

    assert!(!format!("{:?}", device.asked).contains(FOREIGN_ORG));
    let sent = device.sent_updates();
    assert_eq!(sent.len(), 1, "{:?}", device.paths());
    let text = |name: &str| sent[0][name].as_str().unwrap();
    let opened = decrypt_document_loro_update(
        &PureRustBulkCrypto,
        &device.served.document_dek,
        &DocumentUpdateRecordMeta {
            organization_id: ORG_ID,
            document_id: DOC_ID,
            content_key_epoch: 1,
            update_id: text("id"),
            partial_start_vv: text("partialStartVersionVector"),
            partial_end_vv: text("partialEndVersionVector"),
            dependency_vv: text("dependencyVersionVector"),
        },
        text("plaintextHash"),
        text("encryptedData"),
    );
    assert!(
        opened.is_ok(),
        "it has to open with the key of the true organization"
    );
}

/// A second factor is for the user to add, and the check goes on by itself then.
#[test]
fn an_answer_that_does_not_come_is_asked_for_again() {
    let two_factors = "organization_two_factor_required";
    let two_factors = json!({ "code": two_factors, "error": "Two factors, please" });
    for refusal in [(503, json!({ "error": "busy" })), (403, two_factors)] {
        check_again_after(refusal);
    }
}

fn check_again_after(refusal: (u16, Value)) {
    let mut device = Device::with_synced_note();
    device.edit_offline();
    device.record_deletion(FOREIGN_ORG, true);
    let policy = std::mem::replace(&mut device.policy, refusal);
    device.start_and_serve();
    assert_eq!(device.checks(), 1, "{:?}", device.paths());
    assert_eq!((device.deleted_in(), device.queued()), (Some(foreign()), 1));

    device.policy = policy;
    device.wait_and_serve();
    assert_eq!(device.checks(), 2, "{:?}", device.paths());
    assert_eq!((device.deleted_in(), device.queued()), (None, 0));
}

/// The app is closed while the answer is on its way, and again before the folder is
/// listed: the copy is there all the time, and nobody is asked twice for an answer.
#[test]
fn an_app_that_closes_halfway_goes_on_at_the_next_start() {
    let mut device = Device::with_synced_note();
    device.edit_offline();
    device.record_deletion(FOREIGN_ORG, true);
    let asks_for_policy = |step: &Value| {
        let (_, _, url, _) = find_http_effect(step)?;
        url.contains("/principals/organization/").then_some(())
    };
    device.start();
    let _ = device.call("syncStep", &json!({}));
    assert_eq!((device.deleted_in(), device.queued()), (Some(foreign()), 1));
    assert!(device.copy().is_some());

    device.start();
    let mut step = device.call("syncStep", &json!({}));
    for _ in 0..20 {
        let was_policy = asks_for_policy(&step).is_some();
        let (id, _, url, body) = find_http_effect(&step).expect("the check is due");
        let (status, answer) = device.answer(url.trim_start_matches(API), &body);
        step = deliver_http_json(&device.host, &mut device.state, id, status, &answer);
        if was_policy && device.deleted_in().is_none() {
            break;
        }
    }
    assert_eq!((device.deleted_in(), device.queued()), (None, 1));
    assert!(device.copy().is_some());

    device.start_and_serve();
    assert_eq!(device.checks(), 0, "{:?}", device.paths());
    assert_eq!(
        (device.shown_in().as_deref(), device.queued()),
        (Some(CTR_ID), 0)
    );
}

/// The same forged deletion is taken back once. If it is recorded again, the server
/// must not have the device go round in circles.
#[test]
fn one_deletion_is_looked_into_once() {
    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, false);
    device.start_and_serve();
    assert_eq!(device.deleted_in(), None);
    device.record_deletion(FOREIGN_ORG, false);
    device.asked.clear();
    device.start_and_serve();
    assert_eq!((device.checks(), device.deleted_in()), (0, Some(foreign())));
}

/// Nothing contradicts a deletion if this device has verified nothing else.
#[test]
fn a_deletion_without_another_verified_head_is_left_alone() {
    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, false);
    delete_access_manifest_checkpoint(&mut device.storage(), "document", ORG_ID, DOC_ID).unwrap();
    device.start_and_serve();
    assert_eq!((device.checks(), device.deleted_in()), (0, Some(foreign())));
}

/// Pausing an unrelated organization must not park recovery of an unpaused one;
/// pausing the document's known organization itself holds recovery until resumed.
#[test]
fn a_false_deletion_recovers_while_another_organization_is_paused() {
    let paused_other = "88888888-2222-4333-8444-555555555555";
    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, false);

    let paused = StringSet::from([ORG_ID.to_owned()]);
    write_org_sync_pause_change(&mut device.storage(), &paused, &[ORG_ID.to_owned()], &[]).unwrap();
    device.start_and_serve();
    assert_eq!(
        (device.checks(), device.deleted_in()),
        (0, Some(foreign())),
        "a paused known organization must wait: {:?}",
        device.paths()
    );

    let paused = StringSet::from([paused_other.to_owned()]);
    write_org_sync_pause_change(
        &mut device.storage(),
        &paused,
        &[paused_other.to_owned()],
        &[(ORG_ID.to_owned(), "resume-1".to_owned())],
    )
    .unwrap();
    device.asked.clear();
    device.start_and_serve();
    assert_eq!(device.checks(), 1, "{:?}", device.paths());
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
    assert_eq!(device.full_listings(), 1);
}

/// When the same document has verified heads in two organizations (an earlier-sorting
/// stranger org and the user's org) plus a foreign deletion, settling the stranger org
/// still checks the user's org in the same run without waiting for a restart.
#[test]
fn a_second_contradicted_organization_for_the_same_document_still_recovers() {
    let earlier_org = "00000000-2222-4333-8444-555555555555";
    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, false);
    let planted = AccessManifestCheckpoint {
        object_kind: "document".to_owned(),
        organization_id: earlier_org.to_owned(),
        object_id: DOC_ID.to_owned(),
        epoch: 1,
        manifest_hash: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
            .to_owned(),
        updated_at: NOW.to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut device.storage(), &planted).unwrap();
    let _ = device.extra_policies.insert(
        earlier_org.to_owned(),
        (200, policy_of(earlier_org, &device.stranger)),
    );

    device.start_and_serve();
    assert_eq!(device.checks(), 2, "{:?}", device.paths());
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
    assert_eq!(device.full_listings(), 1);
    let incidents = device.incidents();
    assert!(
        incidents.contains(&("organization.undecided".to_owned(), Some(foreign()), 1)),
        "{incidents:?}"
    );
    assert!(
        incidents.contains(&("organization.accepted".to_owned(), Some(foreign()), 1)),
        "{incidents:?}"
    );
}

/// After a full rescan restores links for a preserved copy, both queued edits on a
/// zero-update server document and pending attachments run in the same pass.
#[test]
fn unsent_zero_update_edit_and_pending_attachment_sync_after_rescan() {
    let mut device = Device::with_synced_note();
    device.edit_offline();
    device.record_deletion(FOREIGN_ORG, true);
    device.advertised_update_count = 0;
    device.start_and_serve();
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
    assert_eq!(device.queued(), 0, "{:?}", device.paths());
    assert_eq!(device.sent_updates().len(), 1, "{:?}", device.paths());

    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, true);
    device.advertised_update_count = 0;
    upsert_pending_attachment(
        &mut device.storage(),
        &PendingAttachmentRecord {
            local_id: NOTE.to_owned(),
            slot_id: "slot-1".to_owned(),
            name: "photo.jpg".to_owned(),
            mime_type: Some("image/jpeg".to_owned()),
            storage_key: "blob-key-1".to_owned(),
            byte_length: 12,
            content_sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                .to_owned(),
            created_at: NOW.to_owned(),
            requeued: false,
            upload: None,
        },
    )
    .unwrap();
    device.start();
    let _ = device.call(
        "installBlobKey",
        &json!({
            "blobKeyBase64": encode_canonical_base64(&[7_u8; 32]),
            "blobNamespace": "ns-false-deletions",
        }),
    );
    device.serve();
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
    assert!(
        device
            .paths()
            .contains(&"/documents/writer-projections/query"),
        "pending attachment lane must run after full rescan: {:?}",
        device.paths()
    );
}
