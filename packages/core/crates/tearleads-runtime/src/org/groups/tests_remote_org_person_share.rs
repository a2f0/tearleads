//! Giving a person access to a folder. The page names only the two, and the engine reads who
//! the person is and the folder, as both are now.

use std::collections::BTreeMap;

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_access_manifest_checkpoint,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_engine::sync::mutations::CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED;
use tearleads_engine::sync::projections_wire::compute_access_manifest_bundle_digest;

use tearleads_proto::engine::v1 as pb;

use super::super::deleted_folders::store_folder;
use super::*;
use crate::remote::tests_remote_mutations_fixtures::build_share_ack;

#[path = "tests_remote_org_person_share_recite.rs"]
mod share_recite;

fn author_from_change(default_alice: &LiveActor, change: &Value) -> pb::SyncAuthorCredentials {
    let Some(obj) = change.get("author").and_then(Value::as_object) else {
        return default_alice.proto_author();
    };
    let mut author = pb::SyncAuthorCredentials::default();
    if let Some(s) = obj.get("organizationId").and_then(Value::as_str) {
        s.clone_into(&mut author.organization_id);
    }
    if let Some(s) = obj.get("signerUserId").and_then(Value::as_str) {
        s.clone_into(&mut author.signer_user_id);
    }
    author.signer_device_id = obj
        .get("signerDeviceId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    author.use_enrolled_device_signer = obj
        .get("useEnrolledDeviceSigner")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    author.signer_public_key = obj
        .get("signerPublicKeyBase64")
        .and_then(Value::as_str)
        .map(|b| tearleads_core::keying::base64::decode_canonical_base64(b).unwrap());
    author.signer_secret_key = obj
        .get("signerSecretKeyBase64")
        .and_then(Value::as_str)
        .map(|b| tearleads_core::keying::base64::decode_canonical_base64(b).unwrap());
    author
}

fn proto_status_to_test_json(status: &pb::SyncStatus) -> Value {
    let effects: Vec<Value> = status
        .effects
        .iter()
        .filter_map(|e| match &e.effect {
            Some(pb::host_effect::Effect::SendHttp(http)) => {
                let method = match http.method() {
                    pb::SyncHttpMethod::Post => "POST",
                    pb::SyncHttpMethod::Put => "PUT",
                    pb::SyncHttpMethod::Patch => "PATCH",
                    pb::SyncHttpMethod::Delete => "DELETE",
                    pb::SyncHttpMethod::Get | pb::SyncHttpMethod::Unspecified => "GET",
                };
                let headers: Vec<Value> = http
                    .headers
                    .iter()
                    .map(|h| json!({ "name": h.name, "value": h.value }))
                    .collect();
                let body_b64 = http
                    .body
                    .as_deref()
                    .map(tearleads_core::keying::base64::encode_canonical_base64);
                Some(json!({
                    "type": "sendHttp",
                    "requestId": http.request_id,
                    "method": method,
                    "url": http.url,
                    "headers": headers,
                    "bodyBase64": body_b64,
                }))
            }
            _ => None,
        })
        .collect();
    let last_wf = status
        .last_workflow_result
        .as_ref()
        .and_then(|wf| {
            let pb::sync_workflow_result::Result::RemoteWorkflow(rw) = wf.result.as_ref()?;
            let mut obj = json!({
                "requestId": rw.request_id,
                "ok": rw.ok,
                "operation": rw.operation,
                "error": rw.error,
                "errorCode": rw.error_code,
                "status": rw.status,
            });
            if let Some(raw) = rw.data_json.as_deref()
                && let Ok(parsed) = serde_json::from_str::<Value>(raw)
            {
                obj["data"] = parsed;
            }
            Some(obj)
        })
        .unwrap_or(Value::Null);
    json!({
        "effects": effects,
        "activeHttpRequestIds": status.active_http_request_ids,
        "pendingHttpRequestId": status.pending_http_request_id,
        "lastWorkflowResult": last_wf,
    })
}

impl Groups {
    /// Asks for a person to get or lose the container, as the page does. Alice signs that,
    /// unless `change` names somebody else.
    pub(in super::super) fn ask_access(&mut self, operation: &str, change: &Value) -> Value {
        let alice = live_actor(&self.fx.alice, ORG_ID);
        let author = author_from_change(&alice, change);
        let subject_id = change["subjectId"].as_str().unwrap();
        let mut req = match operation {
            "share" => crate::test_host::share_container_req(
                author,
                CONTAINER_ID,
                subject_id,
                change["accessLevel"].as_str().unwrap(),
            ),
            "revoke" => crate::test_host::revoke_container_req(author, CONTAINER_ID, subject_id),
            other => panic!("unexpected container operation {other}"),
        };
        req.claim_token = change
            .get("claimToken")
            .and_then(Value::as_str)
            .map(str::to_owned);
        req.now_iso = change
            .get("nowIso")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let status =
            crate::test_host::remote_container_mutation_proto(&self.host, &mut self.state, &req);
        proto_status_to_test_json(&status)
    }

    pub(super) fn serve_policies_proto(
        &mut self,
        server: &NativeCallbackHost,
        mut next: pb::SyncStatus,
    ) -> (pb::SyncStatus, Vec<String>) {
        let mut read = Vec::new();
        while !next.active_http_request_ids.is_empty() {
            let (id, _, url, _) = crate::test_host::find_proto_http(&next).unwrap();
            let path = url.split_once('?').map_or(url.as_str(), |(path, _)| path);
            let Some(path) = path.strip_suffix("/policy") else {
                break;
            };
            let principal_id = path.rsplit('/').next().unwrap();
            let answer = served_policy(server, principal_id);
            read.push(principal_id.to_owned());
            next = crate::test_host::deliver_http_json_proto(
                &self.host,
                &mut self.state,
                id,
                200,
                &answer,
            );
        }
        (next, read)
    }

    /// Asks for the container to be shared with Bob as `change` says, and answers what the
    /// engine reads first.
    pub(super) fn share_with_bob(&mut self, folder: &Value, change: &Value) -> Value {
        let asked = self.ask_access("share", change);
        self.serve_bob_and(folder, asked)
    }

    /// Answers what the engine reads about groups and the organization from `next` on, as
    /// `server` has them. Returns its next other request, and whose policies it read.
    pub(super) fn serve_policies(
        &mut self,
        server: &NativeCallbackHost,
        mut next: Value,
    ) -> (Value, Vec<String>) {
        let mut read = Vec::new();
        while next["activeHttpRequestIds"] != json!([]) {
            let (id, _, url, _) = first_http(&next);
            // A read may name the state that it wants.
            let path = url.split_once('?').map_or(url.as_str(), |(path, _)| path);
            let Some(path) = path.strip_suffix("/policy") else {
                break;
            };
            let principal_id = path.rsplit('/').next().unwrap();
            let answer = served_policy(server, principal_id);
            read.push(principal_id.to_owned());
            next = deliver_json(&self.host, &mut self.state, id, 200, &answer);
        }
        (next, read)
    }

    /// Answers what the engine reads about Bob and the container, which is `folder`, from
    /// `next` on. Returns its next other request.
    pub(super) fn serve_bob_and(&mut self, folder: &Value, mut next: Value) -> Value {
        while next["activeHttpRequestIds"] != json!([]) {
            let bob = &self.fx.bob;
            let (id, _, url, _) = first_http(&next);
            let answer = if url.ends_with(&format!("/auth/user-identity/{BOB_ID}")) {
                bob.identity(BOB_ID)
            } else if url.contains(&format!("/auth/device-states/{BOB_ID}")) {
                let mut devices = bob.first_device(BOB_ID, bob.epoch_secret[0]).0;
                if url.contains("?afterVersion=1") {
                    devices["links"] = json!([]);
                }
                devices
            } else if url.ends_with("/writer-projections/query") {
                served(folder)
            } else {
                break;
            };
            next = deliver_json(&self.host, &mut self.state, id, 200, &answer);
        }
        next
    }
}

fn with_bob(access_level: &str) -> Value {
    json!({ "subjectId": BOB_ID, "accessLevel": access_level })
}

/// The request that `step` sends to share the container.
fn share_in(step: &Value) -> (u64, Value) {
    let (id, _, url, body) = first_http(step);
    assert!(
        url.ends_with(&format!("/containers/{CONTAINER_ID}/share")),
        "{url}"
    );
    (id, body)
}

#[test]
fn a_share_is_for_the_person_and_the_folder_as_the_server_has_them() {
    for (before, after) in [(None, "read"), (Some("read"), "write")] {
        let mut shared = Shared::new();
        let folder = match before {
            None => shared.projection.clone(),
            Some(_) => shared.shared_with_bob(),
        };
        let asked = shared.groups.share_with_bob(&folder, &with_bob(after));
        let (_, body) = share_in(&asked);
        let last = folder["path"].as_array().unwrap().last().unwrap();
        let signed_for = &body["event"]["previousManifestHash"];
        assert_eq!(signed_for, &last["manifestHash"], "{before:?}");
        assert_eq!(body["body"]["grant"]["accessLevel"], after);
        let wraps = body["wraps"].as_array().unwrap();
        let to_bob = wraps.iter().find(|wrap| wrap["recipientId"] == BOB_ID);
        let bob = live_actor(&shared.groups.fx.bob, ORG_ID).target;
        let key = &to_bob.unwrap()["recipientKeyFingerprint"];
        assert_eq!(key, &bob.key_fingerprint, "{before:?}");
    }
}

#[test]
fn nothing_is_sent_for_a_person_who_has_the_access_already() {
    let mut shared = Shared::new();
    let folder = shared.shared_with_bob();
    let done = shared.groups.share_with_bob(&folder, &with_bob("read"));
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["ok"], true, "{done}");
    assert_eq!(result["data"], json!({ "outcome": "already_so" }));
    assert_eq!(done["activeHttpRequestIds"], json!([]), "{done}");
}

/// The app installs the credentials again whenever the user goes to another organization.
/// The server then has nothing new to say about Bob's devices.
#[test]
fn a_person_whose_devices_are_known_gets_a_share_under_new_credentials() {
    let mut shared = Shared::new();
    let folder = shared.shared_with_bob();
    let known = shared.groups.share_with_bob(&folder, &with_bob("read"));
    assert_eq!(known["lastWorkflowResult"]["ok"], true, "{known}");
    shared.groups.install_credentials();
    let asked = shared.groups.share_with_bob(&folder, &with_bob("write"));
    let (_, body) = share_in(&asked);
    assert_eq!(body["body"]["grant"]["accessLevel"], "write");
}

/// Somebody else was faster, and gave Bob what he was to get.
#[test]
fn a_share_starts_over_from_the_folder_that_somebody_else_changed() {
    let mut shared = Shared::new();
    let folder = shared.projection.clone();
    let asked = shared.groups.share_with_bob(&folder, &with_bob("read"));
    let (id, _) = share_in(&asked);
    let stale = json!({ "error": "refused", "code": "container_mutation_state_stale" });
    let Groups { host, state, .. } = &mut shared.groups;
    let read_again = deliver_json(host, state, id, 409, &stale);
    let by_then = served(&shared.shared_with_bob());
    let done = shared.serve(&by_then, &read_again);
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["data"]["outcome"], "already_so", "{done}");
}

/// The states of folders that the engine would name to the server instead of asking for them.
fn known_states(shared: &mut Shared) -> &mut BTreeMap<String, Value> {
    let sync = shared.groups.state.sync.as_mut().unwrap();
    &mut sync.engine.held_citations_mut().bundles
}

/// What a share reads counts for the others only once it is done, and what sync learned in the
/// meantime stays. Nor does a new token of the session stop it.
#[test]
fn a_share_that_is_sent_again_keeps_what_was_learned_in_the_meantime() {
    let [forgotten, learned] = ["f", "e"].map(|digit| digit.repeat(64));
    let state_of = |hash: &String| json!({ "manifestHash": hash });
    let mut shared = Shared::new();
    let folder = shared.projection.clone();
    let _ = known_states(&mut shared).insert(forgotten.clone(), state_of(&forgotten));
    let asked = shared.groups.ask_access("share", &with_bob("read"));
    let workflow = first_http(&asked).0;
    let asked = shared.groups.serve_bob_and(&folder, asked);
    let (id, first) = share_in(&asked);

    let _ = known_states(&mut shared).insert(learned.clone(), state_of(&learned));
    let Groups { host, state, .. } = &mut shared.groups;
    let _ = crate::test_host::sync_set_session_proto(
        host,
        state,
        USER_ID,
        "tok-new",
        1_775_044_800_500_u64,
        Some("ws-2"),
    );
    let stale = json!({ "error": "stale", "code": CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED });
    let read_again = deliver_json(host, state, id, 409, &stale);
    let without = json!({
        "bundles": {},
        "omittedBundles": [forgotten],
        "policyEvidenceByOrganization": {},
        "results": [{ "containerId": CONTAINER_ID, "projection": { "bad": true } }],
    });
    let in_full = shared.serve(&without, &read_again);
    assert!(known_states(&mut shared).contains_key(&forgotten));
    let again = shared.serve(&served(&folder), &in_full);
    let (id, second) = share_in(&again);
    assert_ne!(
        first["wraps"], second["wraps"],
        "sealed with the same numbers"
    );
    assert!(known_states(&mut shared).contains_key(&forgotten));

    let before = &folder["path"][0]["state"];
    let ack = build_share_ack(&second, before);
    let Groups { host, state, .. } = &mut shared.groups;
    let done = deliver_json(host, state, id, 200, &ack);
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["ok"], true, "{done}");
    assert_eq!(result["requestId"], workflow);
    let epoch = before["epoch"].as_u64().unwrap() + 1;
    assert_eq!(result["data"]["ack"]["manifestEpoch"], epoch);
    assert!(!known_states(&mut shared).contains_key(&forgotten));
    assert!(known_states(&mut shared).contains_key(&learned));
}

/// A folder in the container.
pub(super) const BELOW_ID: &str = "88888888-8888-4888-8888-888888888888";

impl Shared {
    /// This device holds [`BELOW_ID`] and has verified it.
    pub(super) fn hold_a_folder_below(&self) {
        let above = Some((CONTAINER_ID, &self.groups.container));
        self.hold_below(above);
    }

    /// This device lists [`BELOW_ID`] in the container. `above` is where it was signed to be.
    fn hold_below(&self, above: Option<(&str, &ContainerFixture)>) {
        let host = &self.groups.host;
        let alice = live_actor(&self.groups.fx.alice, ORG_ID);
        let below = container(host, BELOW_ID, above, None, &alice);
        self.pin_below(&below);
    }

    /// Stores [`BELOW_ID`] in [`CONTAINER_ID`] with its verified manifest pin.
    pub(super) fn pin_below(&self, below: &ContainerFixture) {
        self.pin_child_folder(BELOW_ID, Some(CONTAINER_ID), below);
    }

    /// Stores `folder_id` under `parent_id` with its verified manifest pin.
    pub(super) fn pin_child_folder(
        &self,
        folder_id: &str,
        parent_id: Option<&str>,
        fixture: &ContainerFixture,
    ) {
        let host = &self.groups.host;
        store_folder(host, CONTAINER_ID, None, None);
        store_folder(host, folder_id, parent_id, None);
        let mut storage = HostStoragePort::new(host);
        let newest = AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: folder_id.to_owned(),
            epoch: 1,
            manifest_hash: fixture.manifest_hash.clone(),
            updated_at: NOW_ISO.to_owned(),
        };
        let _ = advance_access_manifest_checkpoint(&mut storage, &newest).unwrap();
        let verified = VerifiedAccessManifestBundle {
            manifest_hash: fixture.manifest_hash.clone(),
            organization_id: ORG_ID.to_owned(),
            object_kind: "container".to_owned(),
            object_id: folder_id.to_owned(),
            epoch: 1,
            bundle_digest: compute_access_manifest_bundle_digest(&fixture.bundle).unwrap(),
            bundle_json: fixture.bundle.to_string(),
            verified_at: NOW_ISO.to_owned(),
        };
        write_verified_manifest_bundles(&mut storage, &[verified], NOW_ISO).unwrap();
    }
    pub(super) fn assert_recited_and_move_intent_kept(&self, recited_ids: &[&str], moved_id: &str) {
        let mut storage = HostStoragePort::new(&self.groups.host);
        for &cid in recited_ids {
            let cp = get_access_manifest_checkpoint(&mut storage, "container", ORG_ID, cid)
                .unwrap()
                .unwrap();
            assert_eq!(cp.epoch, 2, "{cid} recite must persist");
        }
        assert!(
            get_local_intent(&mut storage, LocalIntentLane::ContainerMove, moved_id)
                .unwrap()
                .is_some(),
            "queued local move intent must survive committed workflow"
        );
    }
}

/// Whether the session still goes by the container as it was before the share.
fn knows_the_old_container(shared: &Shared) -> bool {
    let sync = shared.groups.state.sync.as_ref().unwrap();
    let executor = sync.executor.as_ref().unwrap();
    let known = executor.cached_verified_container_projection(CONTAINER_ID);
    known.is_some()
}

/// The step after the server accepted a share of the container.
fn share_above(shared: &mut Shared) -> Value {
    let folder = shared.projection.clone();
    let asked = shared.groups.share_with_bob(&folder, &with_bob("read"));
    let (id, sent) = share_in(&asked);
    let ack = build_share_ack(&sent, &folder["path"][0]["state"]);
    let Groups { host, state, .. } = &mut shared.groups;
    let executor = state.sync.as_mut().unwrap().executor.as_mut().unwrap();
    executor.prime_verified_container_projection(CONTAINER_ID.to_owned(), folder);
    deliver_json(host, state, id, 200, &ack)
}

/// After the share, the device signs the folder below again.
fn sign_below_again(shared: &mut Shared) -> u64 {
    shared.hold_a_folder_below();
    let next = share_above(shared);
    let (id, _, url, _) = first_http(&next);
    assert!(url.ends_with(&format!("/{BELOW_ID}/recite")), "{url}");
    id
}

#[test]
fn a_share_stands_whatever_becomes_of_the_folders_below() {
    let answers = [
        // It confirms something else than what the device signed.
        (200, "none"),
        (401, "unauthorized"),
        (402, "payment_required"),
        (403, "forbidden"),
        (500, "internal"),
    ];
    for (status, code) in answers {
        let mut shared = Shared::new();
        let id = sign_below_again(&mut shared);
        // The share is not done yet, so nothing in the session changes.
        assert!(knows_the_old_container(&shared), "{status}");
        let Groups { host, state, .. } = &mut shared.groups;
        let answer = json!({ "error": "refused", "code": code });
        let done = deliver_json(host, state, id, status, &answer);
        let result = &done["lastWorkflowResult"];
        assert_eq!(result["ok"], true, "{status}: {done}");
        assert_eq!(result["data"]["ack"]["containerId"], CONTAINER_ID);
        assert!(!knows_the_old_container(&shared), "{status}");
    }
}

/// Its list and the signature disagree, so the device refuses to sign it again.
#[test]
fn a_folder_that_was_not_signed_to_be_below_is_an_incident_of_the_share() {
    let mut shared = Shared::new();
    shared.hold_below(None);
    let done = share_above(&mut shared);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    let mut storage = HostStoragePort::new(&shared.groups.host);
    let incidents = list_security_incidents(&mut storage, 10).unwrap();
    let told: Vec<_> = incidents
        .iter()
        .map(|it| {
            (
                it.code.as_str(),
                it.operation.as_str(),
                it.object_id.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        told,
        [("missing_dependency", "container.recite", Some(CONTAINER_ID))]
    );
}

/// Nothing can be read before live sync has started.
#[test]
fn a_share_needs_live_sync() {
    let mut groups = Groups::signed_out();
    let folder = create(&[&groups.container])["metadataProjection"].clone();
    let refused = groups.share_with_bob(&folder, &with_bob("read"));
    assert_eq!(refused["activeHttpRequestIds"], json!([]), "{refused}");
    let error = refused["lastWorkflowResult"]["error"].as_str().unwrap();
    assert!(error.contains("installed sync credentials"), "{error}");
}
