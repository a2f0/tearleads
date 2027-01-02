//! A device detaches an attachment only while the document does not record it.
//! The tests cover slots that were removed, recorded again by a restore, or
//! removed twice while the app stays open.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_core::canonical::StringMap;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::document_shape::DocumentAttachment;
use crate::test_support::json_resp;
use crate::test_support::{AttachmentTestFixture, TestRng};

use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_http::SyncStepProgress;
use crate::sync::steps::step_machine_attach_security_tests::{
    SEC_ENV, fixture_exec, sec_deps, seed_loro_doc,
};

use super::DetachRemovedSlotsStep;

const LOCAL_ID: &str = "loc-det";
const DOCUMENT_ID: &str = "33333333-4444-4555-8666-777777777777";
const SLOT: &str = "slot-x";

/// Runs one detach pass. `live` says whether the document records the slot,
/// `seen` whether this device has stored that it saw it, and `memory` what the
/// open app still holds about it. Returns the URLs of all requests.
fn detach_pass(live: bool, seen: bool, memory: Option<RemovedSlotDetachState>) -> Vec<String> {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, SEC_ENV.now_ms.try_into().unwrap()).unwrap();
    let mut rng = TestRng(0x41);
    let fx = AttachmentTestFixture::new(&mut rng);
    let mut exec = fixture_exec(&fx);
    let recorded = DocumentAttachment {
        slot_id: SLOT.to_owned(),
        name: "x.pdf".to_owned(),
        mime_type: None,
        byte_length: 3,
        content_sha256: "d".repeat(64),
    };
    seed_loro_doc(
        &mut db,
        LOCAL_ID,
        DOCUMENT_ID,
        if live {
            std::slice::from_ref(&recorded)
        } else {
            &[]
        },
    );
    if seen {
        record_attachment_slots(
            &mut db,
            "note",
            LOCAL_ID,
            DOCUMENT_ID,
            &[SLOT.to_owned()],
            SEC_ENV.now_iso,
        )
        .unwrap();
    }
    if let Some(state) = memory {
        let mut states = StringMap::new();
        let _ = states.insert(SLOT.to_owned(), state);
        exec.set_removed_slot_states(DOCUMENT_ID, states);
    }
    let mut access = fx.access(&"a".repeat(64), &"b".repeat(64));
    access.organization_id = "org-1".to_owned();
    let listing = json!({ "attachments": [{
        "bindingId": "bind-x", "blobId": "blob-x", "slotId": SLOT,
        "documentManifestHash": "a".repeat(64), "bindingEvent": {}, "writeHeader": {},
        "blobKekTargets": { "blobKeyTargetHash": "c".repeat(64), "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": "c".repeat(64), "targets": [] },
        "contentKeyBundle": { "contentKeyEpoch": 1 },
    }] });
    let refusal = json!({ "code": "attachment_document_changed", "error": "changed" });
    let mut held = HeldProjectionCitations::default();
    let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut held);
    let mut step = DetachRemovedSlotsStep::new(
        LOCAL_ID.to_owned(),
        DOCUMENT_ID.to_owned(),
        Value::Null,
        access,
    );
    let (mut warmed, mut incoming, mut requests) = (StringSet::new(), None, Vec::new());
    loop {
        match step.step(&mut deps, incoming.take(), &mut warmed).unwrap() {
            SyncStepProgress::Done(_) => return requests,
            SyncStepProgress::NeedHttp(req) if req.url.ends_with("/detach") => {
                requests.push(req.url);
                incoming = Some(Ok(json_resp(409, &refusal)));
            }
            SyncStepProgress::NeedHttp(req) => {
                requests.push(req.url);
                incoming = Some(Ok(json_resp(200, &listing)));
            }
        }
    }
}

/// The pass asked for the bindings once and then sent one detach.
fn assert_one_detach(requests: &[String]) {
    assert_eq!(requests.len(), 2, "{requests:?}");
    assert!(requests[0].ends_with("/attachments"), "{requests:?}");
    assert!(requests[1].ends_with("/detach"), "{requests:?}");
}

fn refused_earlier() -> RemovedSlotDetachState {
    RemovedSlotDetachState::Refused {
        binding_id: "bind-x".to_owned(),
        version_vector: "an-older-version".to_owned(),
    }
}

#[test]
fn a_restored_slot_is_not_detached_after_an_earlier_refusal() {
    assert_eq!(
        detach_pass(true, true, Some(refused_earlier())),
        Vec::<String>::new()
    );
}

#[test]
fn a_restored_slot_is_not_detached_after_a_failed_listing() {
    assert_eq!(
        detach_pass(true, true, Some(RemovedSlotDetachState::Seen)),
        Vec::<String>::new()
    );
}

#[test]
fn a_slot_removed_again_is_detached_again() {
    assert_one_detach(&detach_pass(
        false,
        true,
        Some(RemovedSlotDetachState::None),
    ));
}

#[test]
fn a_slot_that_stays_removed_is_detached_at_the_newer_version() {
    assert_one_detach(&detach_pass(false, true, Some(refused_earlier())));
}
