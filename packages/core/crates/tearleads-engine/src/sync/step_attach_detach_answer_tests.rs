//! What the detach step makes of the API's answers: a slot without a binding, a
//! refusal, an access state that is stale once or every time, and a slot that
//! somebody restores while the step waits for an answer.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use loro::LoroDoc;
use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind,
    remove_document_attachments,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::test_support::{AttachmentTestFixture, TestRng};

use crate::sync::SyncError;
use crate::sync::document_sync_types::WriterKeyIdentity;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::projections_citations::HeldProjectionCitations;
use crate::sync::step_http::SyncStepProgress;
use crate::sync::step_machine_attach_security_tests::{
    SEC_ENV, sec_deps, sec_json_resp, seed_loro_doc,
};
use crate::sync::step_machine_repair_fixture::{TestActor, build_stale_ancestor_doc_fixture};

use super::DetachRemovedSlotsStep;

const LOCAL_ID: &str = "loc-det";
const DOCUMENT_ID: &str = "33333333-4444-4555-8666-777777777777";
const ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
const USER_ID: &str = "44444444-5555-4666-8777-888888888888";
const DEVICE_ID: &str = "55555555-6666-4777-8888-999999999999";

/// The answer during which another writer's restore of a slot arrives.
#[derive(Clone, Copy, PartialEq, Eq)]
enum RestoredDuring {
    Listing,
    AccessRefresh,
}

/// A device that saw `slots` in a document that no longer records them.
struct Device {
    restored: Option<(&'static str, RestoredDuring)>,
    /// The organization that the access state named before any refresh.
    organization_id: &'static str,
    /// The document of the writer who restored a slot.
    other_writer: Option<LoroDoc>,
    db: NativeSqliteConnection,
    exec: DefaultSyncLaneExecutor,
    rng: TestRng,
    /// The document's access state, as the API serves it on a refresh.
    served_access: Value,
}

impl Device {
    fn new(slots: &[&str]) -> Self {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
        let mut rng = TestRng(0x24);
        let actor = new_actor();
        let (served_access, _, _) =
            build_stale_ancestor_doc_fixture(&mut rng, &actor, ORG_ID, DOCUMENT_ID, false);
        seed_loro_doc(&mut db, LOCAL_ID, DOCUMENT_ID, &[]);
        let slots: Vec<String> = slots.iter().map(|slot| (*slot).to_owned()).collect();
        record_attachment_slots(
            &mut db,
            "note",
            LOCAL_ID,
            DOCUMENT_ID,
            &slots,
            SEC_ENV.now_iso,
        )
        .unwrap();
        Self {
            restored: None,
            organization_id: ORG_ID,
            other_writer: None,
            db,
            exec: new_executor(actor),
            rng,
            served_access,
        }
    }

    /// The app starts again: only what is stored remains.
    fn restart(&mut self) {
        self.exec = new_executor(new_actor());
    }

    /// The writer who restored `slot` removes it, and this device pulls that.
    fn pull_another_removal(&mut self, slot: &str) {
        let doc = self.other_writer.take().unwrap();
        let before = encode_version_vector(&doc);
        remove_document_attachments(&doc, &[slot]).unwrap();
        let update = export_updates_since(&doc, Some(&before)).unwrap();
        store_pulled_update(&mut self.db, 3, &update);
    }

    /// Runs one pass against a server that still binds `bound`. `judge` answers
    /// each detach. Returns the slots whose detach was sent, in order.
    fn pass(
        &mut self,
        bound: &[&str],
        mut judge: impl FnMut(&str) -> HttpResponse,
    ) -> (Vec<String>, Result<(), SyncError>) {
        let fx = AttachmentTestFixture::new(&mut self.rng);
        let mut access = fx.access(&"a".repeat(64), &"b".repeat(64));
        access.organization_id = self.organization_id.to_owned();
        let listing = Value::Array(bound.iter().map(|slot| binding(slot)).collect());
        let mut held = HeldProjectionCitations::default();
        let mut deps = sec_deps(&mut self.exec, &mut self.db, None, &mut self.rng, &mut held);
        let mut step = DetachRemovedSlotsStep::new(
            LOCAL_ID.to_owned(),
            DOCUMENT_ID.to_owned(),
            Value::Null,
            access,
        );
        let (mut warmed, mut incoming, mut sent) = (BTreeSet::new(), None, Vec::new());
        loop {
            let request: HttpRequest = match step.step(&mut deps, incoming.take(), &mut warmed) {
                Ok(SyncStepProgress::Done(_)) => return (sent, Ok(())),
                Ok(SyncStepProgress::NeedHttp(request)) => request,
                Err(err) => return (sent, Err(err)),
            };
            let answer = if request.url.ends_with("/detach") {
                let slot = bound
                    .iter()
                    .find(|slot| request.url.contains(&format!("/bind-{slot}/")))
                    .unwrap();
                sent.push((*slot).to_owned());
                judge(slot)
            } else {
                let (body, moment) = if request.url.ends_with("/attachments") {
                    (&listing, RestoredDuring::Listing)
                } else {
                    (&self.served_access, RestoredDuring::AccessRefresh)
                };
                if let Some((slot, _)) = self.restored.take_if(|(_, during)| *during == moment) {
                    self.other_writer = Some(record_slot_again(deps.storage, slot));
                }
                sec_json_resp(200, body)
            };
            incoming = Some(Ok(answer));
        }
    }

    fn state(&mut self, slot: &str) -> Option<RemovedSlotDetachState> {
        let states = self.exec.take_removed_slot_states(DOCUMENT_ID)?;
        let state = states.get(slot).cloned();
        self.exec.restore_removed_slot_states(DOCUMENT_ID, states);
        state
    }
}

fn new_actor() -> TestActor {
    TestActor::new(55, ORG_ID, USER_ID, DEVICE_ID)
}

fn new_executor(actor: TestActor) -> DefaultSyncLaneExecutor {
    let signer_key = actor.author.signer_public_key.clone();
    let mut exec = DefaultSyncLaneExecutor::new(actor.author, actor.caller_keys, "note", 77);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(USER_ID, DEVICE_ID, &actor.signer_fp),
        signer_key,
    )
    .unwrap();
    exec
}

/// Another writer's update that records `slot` in the document again.
fn record_slot_again(db: &mut NativeSqliteConnection, slot: &str) -> LoroDoc {
    let doc = create_document_with_peer_id(78).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    let attachment = DocumentAttachment {
        slot_id: slot.to_owned(),
        name: "x.pdf".to_owned(),
        mime_type: None,
        byte_length: 3,
        content_sha256: "d".repeat(64),
    };
    add_document_attachments(&doc, &[attachment]).unwrap();
    store_pulled_update(db, 2, &export_updates_since(&doc, None).unwrap());
    doc
}

fn store_pulled_update(db: &mut NativeSqliteConnection, number: u32, update: &[u8]) {
    let update = DocumentHistoryUpdate {
        id: format!("settled:{LOCAL_ID}:{number}"),
        app_kind: "note".to_owned(),
        local_id: LOCAL_ID.to_owned(),
        update_data: encode_base64(update),
        created_at: SEC_ENV.now_iso.to_owned(),
        state: HistoryUpdateState::SettledTail {
            origin: SettledTailOrigin::Remote,
            rekey_count: 0,
        },
    };
    append_history_updates(db, &[update]).unwrap();
}

fn binding(slot: &str) -> Value {
    json!({
        "bindingId": format!("bind-{slot}"), "blobId": format!("blob-{slot}"), "slotId": slot,
        "documentManifestHash": "a".repeat(64), "bindingEvent": {}, "writeHeader": {},
        "blobKekTargets": { "blobKeyTargetHash": "c".repeat(64), "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": "c".repeat(64), "targets": [] },
        "contentKeyBundle": { "contentKeyEpoch": 1 },
    })
}

fn detached(slot: &str) -> HttpResponse {
    sec_json_resp(
        200,
        &json!({
            "bindingId": format!("bind-{slot}"), "blobId": format!("blob-{slot}"),
            "documentId": DOCUMENT_ID, "slotId": slot, "eventHash": "f".repeat(64),
        }),
    )
}

fn refused(code: &str) -> HttpResponse {
    sec_json_resp(409, &json!({ "code": code, "error": code }))
}

#[test]
fn one_refused_slot_does_not_hold_up_the_others_and_is_not_sent_again() {
    let mut device = Device::new(&["a-refused", "b-bound", "c-unbound"]);

    let (sent, result) = device.pass(&["a-refused", "b-bound"], |slot| match slot {
        "a-refused" => refused("attachment_document_changed"),
        _ => detached(slot),
    });

    result.unwrap();
    assert_eq!(sent, ["a-refused", "b-bound"]);
    let Some(RemovedSlotDetachState::Refused { binding_id, .. }) = device.state("a-refused") else {
        panic!("the refusal was not kept");
    };
    assert_eq!(binding_id, "bind-a-refused");
    assert_eq!(device.state("b-bound"), Some(RemovedSlotDetachState::None));
    assert_eq!(
        device.state("c-unbound"),
        Some(RemovedSlotDetachState::None)
    );

    // The document is still at the version that the API refused.
    let (sent, result) = device.pass(&["a-refused"], |_| panic!("sent again"));
    result.unwrap();
    assert!(sent.is_empty(), "{sent:?}");
}

#[test]
fn a_detach_is_sent_again_after_the_access_state_was_stale_once() {
    let mut device = Device::new(&["slot"]);
    let mut answers = 0;

    let (sent, result) = device.pass(&["slot"], |slot| {
        answers += 1;
        if answers == 1 {
            refused("attachment_access_state_stale")
        } else {
            detached(slot)
        }
    });

    result.unwrap();
    assert_eq!(sent, ["slot", "slot"]);
    assert_eq!(device.state("slot"), Some(RemovedSlotDetachState::None));
}

#[test]
fn a_detach_gives_up_when_the_access_state_stays_stale() {
    let mut device = Device::new(&["slot"]);

    let (sent, result) = device.pass(&["slot"], |_| refused("attachment_access_state_stale"));

    assert!(
        matches!(result, Err(SyncError::HttpStatus { status: 409, .. })),
        "{result:?}"
    );
    assert_eq!(sent.len(), 4, "one attempt and three after a refresh");
    // The slot stays noted, so the next pass tries again.
    assert_eq!(device.state("slot"), Some(RemovedSlotDetachState::Seen));
}

#[test]
fn a_slot_restored_during_the_listing_is_not_detached() {
    let mut device = Device::new(&["a-restored", "b-removed"]);
    device.restored = Some(("a-restored", RestoredDuring::Listing));

    let (sent, result) = device.pass(&["a-restored", "b-removed"], detached);

    result.unwrap();
    assert_eq!(sent, ["b-removed"]);
    assert_eq!(device.state("a-restored"), None);
}

#[test]
fn a_slot_restored_during_the_listing_is_detached_when_it_is_removed_later() {
    let mut device = Device::new(&["slot"]);
    device.restored = Some(("slot", RestoredDuring::Listing));

    let (sent, result) = device.pass(&[], detached);

    result.unwrap();
    assert!(sent.is_empty(), "{sent:?}");
    assert_eq!(device.state("slot"), None);

    device.restart();
    device.pull_another_removal("slot");
    let (sent, result) = device.pass(&["slot"], detached);
    result.unwrap();
    assert_eq!(sent, ["slot"]);
}

#[test]
fn another_organization_is_refused_although_the_slot_was_restored() {
    let mut device = Device::new(&["slot"]);
    device.organization_id = "org-before";
    device.restored = Some(("slot", RestoredDuring::AccessRefresh));

    let (sent, result) = device.pass(&["slot"], |_| refused("attachment_access_state_stale"));

    assert_eq!(sent, ["slot"]);
    let error = result.unwrap_err().to_string();
    assert!(error.contains("organization changed"), "{error}");
    // The removal stays noted, so the next pass looks again.
    assert_eq!(device.state("slot"), Some(RemovedSlotDetachState::Seen));
}

#[test]
fn a_slot_restored_during_an_access_refresh_is_not_detached_again() {
    let mut device = Device::new(&["a-restored", "b-removed"]);
    device.restored = Some(("a-restored", RestoredDuring::AccessRefresh));

    let (sent, result) = device.pass(&["a-restored", "b-removed"], |slot| match slot {
        "a-restored" => refused("attachment_access_state_stale"),
        _ => detached(slot),
    });

    result.unwrap();
    assert_eq!(sent, ["a-restored", "b-removed"]);
    assert_eq!(device.state("a-restored"), None);
}
