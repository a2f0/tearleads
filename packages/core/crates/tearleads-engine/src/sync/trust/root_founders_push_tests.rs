//! An edit is sent although its document got into a new folder meanwhile.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin::tests::admin_group_commit_fixtures::SIGNED_AT;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::mutations::ContainerShareRecipient;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_doc_ops::SignedDocumentCreatePlan;
use crate::sync::step_doc::DocumentSyncStepMachine;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::step_recipient_refresh_fixtures::CLOCK;
use crate::sync::steps::step_machine_repair_tests::{
    seed_queued_doc, seed_typed_places_from_projection,
};
use crate::sync::tests::sync_container_query_helpers::{
    encode_document_query_response, share_container_to, sign_second_link,
};
use crate::sync::tests::sync_container_stale_projection_helpers::assert_refused;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_root_plan,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::trust::organization_admins_folder_fixtures::{LOCAL, accepted, served};
use crate::test_support::TestRng;

use super::{Device, ORG_ID, PLANS, Policies, Server, WORK, document_in};

/// Alice's edited document in Carol's [`WORK`]. When Alice's device sends the edit,
/// Carol has put the document into [`PLANS`] as well, which Alice cannot open.
struct Edited {
    document: SignedDocumentCreatePlan,
    before: Value,
    after: Value,
    is_linked: bool,
    /// The state of the document that each edit was sent for.
    sent_for: Vec<String>,
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

fn state_hash(folder: &Value) -> &str {
    text(&folder["path"].as_array().unwrap().last().unwrap()["manifestHash"])
}

impl Edited {
    /// [`PLANS`] is a folder of Carol's, or a stranger's in which she may write.
    fn new(device: &mut Device, by_a_stranger: bool) -> Self {
        let work = device.root_by(&device.carol, ORG_ID, WORK);
        know_from_before(device, &work);
        let maker = if by_a_stranger {
            &device.eve
        } else {
            &device.carol
        };
        let plans = make_root_plan(&mut TestRng(98), ORG_ID, PLANS, maker);
        let mut plans = plans.writer_projection;
        if by_a_stranger {
            let carol = ContainerShareRecipient::User {
                target: &device.carol.target,
                access_level: "write",
            };
            let rng = &mut SplitMixRng(97);
            plans = share_container_to(rng, &plans, maker, &carol, SIGNED_AT).0;
        }
        let document = document_in(device, &work);
        let update = "11111111-2222-4333-8444-5555555555e9";
        seed_queued_doc(&mut device.db, LOCAL, &document.document_id, update);

        let before = served(&document, &work);
        seed_typed_places_from_projection(&mut device.db, "documents", LOCAL, &before);
        let first = &before["documentManifest"];
        let (link, link_hash) = sign_second_link(
            &mut SplitMixRng(99),
            (&document.document_id, text(&first["manifestHash"])),
            [(WORK, state_hash(&work)), (PLANS, state_hash(&plans))],
            &device.carol,
            SIGNED_AT,
        );
        let target = |it: &Value| it["documentKekTargets"]["targets"][0].clone();
        let targets = json!([target(&served(&document, &plans)), target(&before)]);
        let mut after = before.clone();
        after["documentManifest"] = link;
        after["documentManifestHistory"] = json!([first]);
        after["linkedContainerPublicPaths"] = json!([{
            "containerId": PLANS, "containerKeyEpoch": 1, "path": plans["path"],
        }]);
        after["documentContainerManifestHistory"] =
            plans["containerKeks"][0]["containerManifestHistory"].clone();
        after["documentKekTargets"] = json!({
            "linkSetManifestHash": link_hash,
            "documentKeyTargetHash": compute_document_content_key_target_hash(&targets).unwrap(),
            "targets": targets,
        });
        Self {
            document,
            before,
            after,
            is_linked: false,
            sent_for: Vec::new(),
        }
    }

    /// One pass of the lane over the document. The device starts it by itself.
    fn sync(&mut self, device: &mut Device, policies: Policies) -> Result<(), SyncError> {
        let id = self.document.document_id.clone();
        let folders = [&self.before["authorizingContainerPaths"][0]];
        let mut server = Server {
            roster: &mut device.server,
            folders: &folders,
            policies,
            asked: &mut device.asked,
            writes: Vec::new(),
        };
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if request.url.ends_with("/documents/writer-projections/query") {
                let now = if self.is_linked {
                    &self.after
                } else {
                    &self.before
                };
                return encode_document_query_response(now);
            }
            if !request.url.ends_with("/sync") {
                return server.send(request).unwrap();
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            if body["outgoingUpdates"][0].is_object() {
                let state = text(&body["expectedLinkSetManifestHash"]).to_owned();
                self.sent_for.push(state);
            }
            if !std::mem::replace(&mut self.is_linked, true) {
                let code = "document_sync_state_stale";
                return json_resp(409, &json!({ "code": code, "error": "linked" }));
            }
            json_resp(200, &accepted(&self.document, request))
        });
        let mut machine = DocumentSyncStepMachine::new("documents", LOCAL, &id);
        run_step_machine_blocking(
            &mut device.lane,
            &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
                &mut device.db,
                &mut authed_mock_client(&mut http, &CLOCK),
                &PureRustBulkCrypto,
                &mut SplitMixRng(0xED18),
                &mut HeldProjectionCitations::default(),
            ),
            SIGNED_AT,
            |deps, incoming| machine.step(deps, incoming),
        )
        .map(drop)
    }
}

/// The device has this folder from an app version that did not ask who founded its
/// organization, so nothing on the device tells.
fn know_from_before(device: &mut Device, folder: &Value) {
    let state = &folder["path"].as_array().unwrap().last().unwrap()["state"];
    let known = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: ORG_ID.to_owned(),
        object_id: text(&folder["containerId"]).to_owned(),
        epoch: state["epoch"].as_i64().unwrap(),
        manifest_hash: state_hash(folder).to_owned(),
        updated_at: SIGNED_AT.to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut device.db, &known).unwrap();
}

fn queued(device: &mut Device) -> usize {
    let queued = list_queued_history_updates(&mut device.db, "documents", LOCAL);
    queued.unwrap().len()
}

/// The pass asks by itself who founded the organization, once. If that fails, the edit
/// stays here, and the next pass sends it without anything that the user does.
#[test]
fn an_edit_is_sent_although_its_document_got_into_a_new_folder() {
    for fails_first in [false, true] {
        let mut device = Device::new("founder-push");
        let mut edited = Edited::new(&mut device, false);
        if fails_first {
            let err = edited.sync(&mut device, Policies::Status(503));
            let err = err.unwrap_err();
            assert!(err.is_transient_failure(), "{err:?}");
            assert_eq!(queued(&mut device), 1);
            assert_eq!(device.asked.len(), 1, "{:?}", device.asked);
            device.asked.clear();
        }
        edited.sync(&mut device, Policies::Served).unwrap();
        assert_eq!(device.asked.len(), 1, "{:?}", device.asked);
        assert_eq!(queued(&mut device), 0);
        assert_eq!(device.incidents(), 0);
        let states = [&edited.before, &edited.after].map(|it| &it["documentManifest"]);
        let states = states.map(|it| text(&it["manifestHash"]));
        assert_eq!(edited.sent_for, states, "fails first: {fails_first}");
    }
}

/// Carol may write in the stranger's folder and signed the link, so only the question
/// who made that folder stops the edit.
#[test]
fn an_edit_is_not_sent_for_a_new_folder_that_a_stranger_made() {
    let mut device = Device::new("founder-push-stranger");
    let mut edited = Edited::new(&mut device, true);
    let sent = edited.sync(&mut device, Policies::Served);
    assert_refused("stranger", sent, KeyingVerificationCode::SignerMismatch);
    assert_eq!(device.asked.len(), 1, "{:?}", device.asked);
    let before = text(&edited.before["documentManifest"]["manifestHash"]);
    assert_eq!(edited.sent_for, [before]);
    assert!(!device.knows(ORG_ID, PLANS));
    assert_eq!(queued(&mut device), 1);
    assert_eq!(device.incidents(), 1);
}
