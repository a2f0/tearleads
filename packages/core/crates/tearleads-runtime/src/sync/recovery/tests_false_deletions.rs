//! A document that an earlier build recorded as deleted, because a server had made
//! up the proof in an organization of its own, and how the sync takes that back.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;
use std::collections::{BTreeMap, VecDeque};

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint,
    delete_access_manifest_checkpoint, get_access_manifest_checkpoint,
    get_document_purge_checkpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, delete_document_local_records, delete_document_projection, get_document,
    get_document_projection, list_document_container_links, replace_document_container_links,
    set_document_sync_failure, update_document_projection_container,
};
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::crypto_records::DocumentUpdateRecordMeta;

use crate::documents::tests_child_projection_fixtures::build_container_fixture;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::org::tests_remote_org_mutations::API;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, USER_ID, build_remote_signed_update, setup_authed_engine,
    start_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{
    DocProjectionFixture, LiveActor, build_doc_projection_for_container, call_ok,
    deliver_http_json, find_http_effect,
};
use crate::test_host::NativeCallbackHost;

#[path = "tests_false_deletions_edge.rs"]
mod edge;
#[path = "tests_false_deletions_kept.rs"]
mod kept;
#[path = "tests_false_deletions_policy.rs"]
mod policy;

use policy::{pin_identity, policy_of};

const FOREIGN_ORG: &str = "99999999-2222-4333-8444-555555555555";
const STRANGER: &str = "77777777-5555-4666-8777-888888888888";
const NOTE: &str = "l-note";
const UPDATE_ID: &str = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
const NOW: &str = "2026-04-07T00:00:00.000Z";
const FORGED_EVENT: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const FORGED_HEAD: &str = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

/// A device that knows a note in the user's own organization, and the server.
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    actor: LiveActor,
    stranger: LiveActor,
    served: DocProjectionFixture,
    /// The note's text as an update of its own, if the server still has the note.
    update: Option<Value>,
    advertised_update_count: i64,
    fail_doc_lane: bool,
    tamper_stranger_devices: bool,
    fail_stranger_identity_remaining: Cell<usize>,
    policy: (u16, Value),
    extra_policies: BTreeMap<String, (u16, Value)>,
    asked: Vec<(String, Value)>,
    invalidated_slices: Vec<String>,
}

impl Device {
    /// The note is synced, its folder was listed once, and the user has signed in
    /// with their own key.
    fn with_synced_note() -> Self {
        let (host, mut state, actor) = setup_authed_engine(true);
        upsert_synced_ctr(&host, &mut state, CTR_ID, None, "Folder", None);
        let mut rng = HostRng::new(&host);
        let folder = build_container_fixture(&mut rng, ORG_ID, CTR_ID, &actor);
        let served = build_doc_projection_for_container(
            &mut rng, ORG_ID, CTR_ID, &folder, None, DOC_ID, &actor,
        );
        let text = "Mine";
        let update =
            build_remote_signed_update(&host, ORG_ID, DOC_ID, UPDATE_ID, text, &actor, &served);
        let policy = policy_of(ORG_ID, &actor);
        let stranger = LiveActor::new(41, FOREIGN_ORG, STRANGER, "root");
        let mut device = Self {
            host,
            state,
            actor,
            stranger,
            served,
            update: Some(update),
            advertised_update_count: 1,
            fail_doc_lane: false,
            tamper_stranger_devices: false,
            fail_stranger_identity_remaining: Cell::new(0),
            policy: (200, policy),
            extra_policies: BTreeMap::new(),
            asked: Vec::new(),
            invalidated_slices: Vec::new(),
        };
        pin_identity(&device.host, &device.actor, IdentityPinProvenance::SelfPin);
        device.save("Mine");
        device.serve();
        let pin = device.checkpoint(ORG_ID).expect("the head is verified");
        assert_eq!(pin.manifest_hash, device.served.doc_manifest_hash);
        device.start_and_serve();
        assert_eq!(device.full_listings(), 1, "{:?}", device.paths());
        device.asked.clear();
        device
    }

    fn storage(&self) -> HostStoragePort<'_, NativeCallbackHost> {
        HostStoragePort::new(&self.host)
    }

    fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    fn save(&mut self, text: &str) {
        let note = json!({
            "appKind": "documents", "localId": NOTE, "documentId": DOC_ID, "containerId": CTR_ID,
            "organizationId": ORG_ID, "documentKind": "note", "title": "Note", "text": text,
            "runtimePeerSeed": RUNTIME_SEED,
        });
        let _ = self.call("saveDocument", &note);
    }

    /// Edits the note while the device is offline.
    fn edit_offline(&mut self) {
        let sync = self.state.sync.take();
        self.save("Mine, and an edit that was never sent");
        self.state.sync = sync;
    }

    /// What an earlier build did with a proof from `organization_id`: a copy with
    /// unsent edits was kept in no folder, and any other was removed.
    fn record_deletion(&self, organization_id: &str, is_edited: bool) {
        let mut storage = self.storage();
        let head = AccessManifestCheckpoint {
            object_kind: "document".to_owned(),
            organization_id: organization_id.to_owned(),
            object_id: DOC_ID.to_owned(),
            epoch: 1,
            manifest_hash: if organization_id == ORG_ID {
                self.served.doc_manifest_hash.clone()
            } else {
                FORGED_HEAD.to_owned()
            },
            updated_at: NOW.to_owned(),
        };
        let _ = advance_access_manifest_checkpoint(&mut storage, &head).unwrap();
        let deletion = DocumentPurgeCheckpoint {
            document_id: DOC_ID.to_owned(),
            organization_id: organization_id.to_owned(),
            document_manifest_hash: head.manifest_hash,
            purge_event_hash: FORGED_EVENT.to_owned(),
            updated_at: NOW.to_owned(),
        };
        let _ = record_document_purge_checkpoint(&mut storage, &deletion).unwrap();
        replace_document_container_links(&mut storage, DOC_ID, &[], NOW).unwrap();
        if is_edited {
            update_document_projection_container(&mut storage, NOTE, None, NOW).unwrap();
            let failure = DocumentSyncFailure::RemotelyPurged {
                message: "Document was terminally purged on the server".to_owned(),
                attempted_at: NOW.to_owned(),
            };
            let _ =
                set_document_sync_failure(&mut storage, "documents", NOTE, &failure, NOW).unwrap();
        } else {
            let _ = delete_document_local_records(&mut storage, "documents", NOTE).unwrap();
            delete_document_projection(&mut storage, NOTE).unwrap();
        }
    }

    /// The app starts again on what is stored. The socket closes before the server
    /// has acknowledged it, which is when a start looks for what is still owed.
    fn start(&mut self) {
        self.state = start_authed_engine(&self.host, &self.actor, true);
        let _ = crate::test_host::sync_on_ws_close_proto(&self.host, &mut self.state, Some(1006));
    }

    fn start_and_serve(&mut self) {
        self.start();
        self.serve();
    }

    fn identity_json(&self, asked: &str) -> Value {
        let of = if asked == USER_ID {
            &self.actor
        } else {
            &self.stranger
        };
        let pop = crate::sync::tests_http_slot_races::test_root_identity_pop(
            "https://api.example",
            asked,
            &of.author.signer_public_key,
            &of.author.signer_secret_key,
            &of.target.public_key,
        );
        json!({
            "userId": asked,
            "signingPublicKey": encode_canonical_base64(&of.author.signer_public_key),
            "signingKeyFingerprint": of.signer_fp,
            "encapsulationPublicKey": encode_canonical_base64(&of.target.public_key),
            "encapsulationKeyFingerprint": of.target.key_fingerprint,
            "rootIdentityPop": pop,
        })
    }

    fn answer(&self, path: &str, body: &Value) -> (u16, Value) {
        for (org_id, response) in &self.extra_policies {
            if path.starts_with(&format!("/principals/organization/{org_id}/policy")) {
                return response.clone();
            }
        }
        if path.starts_with(&format!("/principals/organization/{ORG_ID}/policy"))
            || path.starts_with(&format!("/principals/organization/{FOREIGN_ORG}/policy"))
        {
            return self.policy.clone();
        }
        if let Some(asked) = path.strip_prefix("/auth/user-identity/") {
            if asked == STRANGER {
                let rem = self.fail_stranger_identity_remaining.get();
                if rem > 0 {
                    self.fail_stranger_identity_remaining.set(rem - 1);
                    return (503, json!({ "error": "busy" }));
                }
            }
            return (200, self.identity_json(asked));
        }
        if path.starts_with("/auth/device-states/") {
            if self.tamper_stranger_devices && path.contains(STRANGER) {
                return (200, json!({ "links": [{ "state": { "version": 1 } }] }));
            }
            return (404, json!({ "error": "no devices" }));
        }
        if path == "/auth/ws-ticket" {
            return (503, json!({ "error": "no socket" }));
        }
        if path == "/documents/writer-projections/query" {
            return (200, self.served.projection.clone());
        }
        if path == "/containers/writer-projections/query" {
            return (
                200,
                wrap_container_projection_batch(&self.served.projection, CTR_ID),
            );
        }
        if let Some(lanes) = body["lanes"].as_array() {
            let pages = lanes.iter().map(|lane| {
                if self.fail_doc_lane && lane["containerId"] == CTR_ID {
                    return json!({
                        "laneId": lane["laneId"],
                        "failure": { "status": 403, "error": "forbidden" },
                    });
                }
                let is_first = lane["watermark"].is_null() && lane["containerId"] == CTR_ID;
                let has_note = is_first && self.update.is_some();
                let mark = json!({ "updatedAt": NOW, "id": DOC_ID });
                let note = json!({
                    "id": DOC_ID, "linkedContainerIds": [CTR_ID], "currentAccessEpoch": 1,
                    "currentAccessStateHash": self.served.doc_manifest_hash,
                    "effectiveAccessLevel": "admin", "updateCount": self.advertised_update_count,
                    "createdAt": NOW, "updatedAt": NOW,
                });
                let items = if has_note { json!([note]) } else { json!([]) };
                let next = if is_first {
                    mark
                } else {
                    lane["watermark"].clone()
                };
                json!({ "laneId": lane["laneId"], "page": {
                    "items": items, "tombstones": [], "hasMore": false, "nextWatermark": next,
                }})
            });
            return (200, json!({ "results": pages.collect::<Vec<_>>() }));
        }
        let sent = body["outgoingUpdates"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let ids: Vec<_> = sent.iter().map(|update| update["id"].clone()).collect();
        let synced = json!({
            "documentId": DOC_ID, "commitLsn": "0/0", "commitLsnMode": "untracked",
            "acceptedOutgoingUpdateIds": ids, "contentKeyBundles": [],
            "updates": [self.update], "pullPage": {
                "hasMore": false, "nextCursor": null, "throughUpdateCount": 1,
                "throughUpdateId": UPDATE_ID,
            },
        });
        if path == "/documents/pulls/query" {
            return (
                200,
                json!({ "results": [{ "documentId": DOC_ID, "sync": synced }] }),
            );
        }
        assert!(path.ends_with("/sync"), "{path}");
        (200, synced)
    }

    /// Answers until the device asks for nothing more. No time passes.
    fn serve(&mut self) {
        let mut waiting = VecDeque::new();
        let mut step = self.call("syncStep", &json!({}));
        for _ in 0..60 {
            let effects = step["effects"].as_array().cloned().unwrap_or_default();
            for eff in &effects {
                if eff["type"] == "invalidateSlices"
                    && let Some(keys) = eff["sliceKeys"].as_array()
                {
                    self.invalidated_slices
                        .extend(keys.iter().filter_map(Value::as_str).map(str::to_owned));
                }
            }
            waiting.extend(effects.into_iter().filter(|it| it["type"] == "sendHttp"));
            let Some(next) = waiting.pop_front() else {
                return;
            };
            let (id, _, url, body) = find_http_effect(&json!({ "effects": [next] })).unwrap();
            let path = url.trim_start_matches(API).to_owned();
            let (status, answer) = self.answer(&path, &body);
            self.asked.push((path, body));
            step = deliver_http_json(&self.host, &mut self.state, id, status, &answer);
        }
        panic!("the device does not come to rest: {:?}", self.paths());
    }

    fn paths(&self) -> Vec<&str> {
        self.asked.iter().map(|(path, _)| path.as_str()).collect()
    }

    /// How often an organization was asked for its policy.
    fn checks(&self) -> usize {
        let is_check = |path: &&str| path.starts_with("/principals/organization/");
        self.paths().into_iter().filter(is_check).count()
    }

    /// How often the folder was listed from its beginning.
    fn full_listings(&self) -> usize {
        let lanes = self
            .asked
            .iter()
            .filter_map(|(_, body)| body["lanes"].as_array());
        let of_folder = lanes.flatten().filter(|lane| lane["containerId"] == CTR_ID);
        of_folder.filter(|lane| lane["watermark"].is_null()).count()
    }

    fn deleted_in(&self) -> Option<String> {
        let found = get_document_purge_checkpoint(&mut self.storage(), DOC_ID).unwrap();
        found.map(|it| it.organization_id)
    }

    fn checkpoint(&self, organization_id: &str) -> Option<AccessManifestCheckpoint> {
        let mut storage = self.storage();
        get_access_manifest_checkpoint(&mut storage, "document", organization_id, DOC_ID).unwrap()
    }

    fn shown_in(&self) -> Option<String> {
        let found = list_document_container_links(&mut self.storage(), DOC_ID).unwrap();
        found.into_iter().next()
    }

    /// The operation, the organization and the count of each incident.
    fn incidents(&self) -> Vec<(String, Option<String>, i64)> {
        let found = list_security_incidents(&mut self.storage(), 10).unwrap();
        let told = |it: &_| -> (String, Option<String>, i64) {
            let it: &tearleads_client::repos::incidents::SecurityIncidentRecord = it;
            (
                it.operation.clone(),
                it.organization_id.clone(),
                it.occurrence_count,
            )
        };
        found.iter().map(told).collect()
    }
}

fn foreign() -> String {
    FOREIGN_ORG.to_owned()
}

/// The note was clean, so nothing of it is left on the device but what it verified.
#[test]
fn a_note_that_only_a_server_called_deleted_comes_back() {
    let mut device = Device::with_synced_note();
    let verified = device.checkpoint(ORG_ID);
    device.record_deletion(FOREIGN_ORG, false);
    assert_eq!(device.shown_in(), None);

    device.start_and_serve();
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(
        device.shown_in().as_deref(),
        Some(CTR_ID),
        "{:?}",
        device.paths()
    );
    assert_eq!(device.checks(), 1, "{:?}", device.paths());
    assert_eq!(device.full_listings(), 1);
    assert_eq!(device.checkpoint(FOREIGN_ORG), None);
    assert_eq!(
        device.checkpoint(ORG_ID),
        verified,
        "nobody can serve an older state"
    );
    let told = ("organization.accepted".to_owned(), Some(foreign()), 1);
    assert_eq!(device.incidents(), [told]);

    device.asked.clear();
    device.start_and_serve();
    assert_eq!(
        (device.checks(), device.full_listings()),
        (0, 0),
        "{:?}",
        device.paths()
    );
    assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
}

/// The record of a true deletion, and a note that nobody deleted.
#[test]
fn a_start_without_a_contradiction_asks_nobody() {
    for is_deleted in [false, true] {
        let mut device = Device::with_synced_note();
        if is_deleted {
            device.record_deletion(ORG_ID, false);
            device.update = None;
        }
        device.start_and_serve();
        assert_eq!(
            (device.checks(), device.full_listings()),
            (0, 0),
            "{:?}",
            device.paths()
        );
        let expected = is_deleted.then(|| ORG_ID.to_owned());
        assert_eq!(device.deleted_in(), expected);
        assert_eq!(device.incidents(), []);
    }
}
