//! A folder state that the server signs itself, and a lane that syncs a document
//! or makes one while the server has the folder in that state.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest};
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use crate::admin_group_commit_fixtures::SIGNED_AT;
use crate::admin_roster_vouching_fixtures::ORG_ID;
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client,
};
use crate::sync_transport_tests::json_resp;

use super::SyncError;
use super::crypto_dek::unwrap_document_dek_from_targets;
use super::crypto_dek_wrap::compute_document_content_key_target_hash;
use super::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use super::executor_doc_ops::{SignedDocumentCreatePlan, create_document_in_container};
use super::mutations::plan_helpers::build_speculative_kek_level;
use super::mutations::wraps::{
    build_container_group_wrap, build_container_parent_wrap, build_container_user_wrap,
};
use super::mutations::{
    AccessEventSignInput, GroupPrincipalPolicyRef, build_container_key_epoch_json,
    derive_container_manifest_from_state, derive_document_link_set_manifest_from_state,
    sign_access_event,
};
use super::organization_admins_tests::{FOLDER, Install};
use super::projections_wire::HeldProjectionCitations;
use super::step_doc::DocumentSyncStepMachine;
use super::step_http::run_step_machine_blocking;
use super::step_recipient_refresh_fixtures::CLOCK;

pub(super) const LOCAL: &str = "local-existing";
pub(super) const CHILD: &str = "ctr-child";
/// The folder key that the server chose.
pub(super) const SERVER_KEY: [u8; 32] = [0xE7; 32];

/// `folder` with a new key, signed by Eve. She uses what the server has: the
/// folder's public states, public keys, and her own account. She does not know
/// the folder's key, so the keyring that her state names does not exist.
pub(super) struct SignedByEve {
    pub(super) projection: Value,
    /// The server's folder key, by its epoch.
    pub(super) keys: StringMap<Zeroizing<[u8; 32]>>,
}

impl SignedByEve {
    pub(super) fn new(
        folder: &Value,
        eve: &UserActor,
        alice: &UserActor,
        group: &GroupPrincipalPolicyRef,
    ) -> Self {
        let mut rng = SplitMixRng(0xE7E);
        let path = folder["path"].as_array().unwrap();
        let levels = folder["containerKeks"].as_array().unwrap();
        let (leaf, level) = (path.last().unwrap(), levels.last().unwrap());
        let (parent, parent_level) = (&path[path.len() - 2], &levels[levels.len() - 2]);
        let epoch = u32::try_from(level["containerKeyEpoch"].as_u64().unwrap()).unwrap() + 1;
        let epoch_id = compute_container_kek_material_id(FOLDER, epoch, &SERVER_KEY).unwrap();
        let pair = derive_container_kek_wrapping_key_pair(FOLDER, &SERVER_KEY).unwrap();
        let public_key = tearleads_core::keying::base64::encode_canonical_base64(&pair.public_key);

        let heads = json!([group.referenced_principal_head_json()]);
        let body = json!({
            "eventType": "container.rekey",
            "parentManifestHash": parent["manifestHash"],
            "containerKeyEpochId": epoch_id,
            "containerKeyPublicKey": public_key,
            "keyringHash": "a".repeat(64),
            "predecessorBridgeHash": "b".repeat(64),
            "referencedPrincipalHeads": heads,
            "referencedUserDeviceHeads": leaf["state"]["referencedUserDeviceHeads"],
        });
        let cited: BTreeSet<String> = path
            .iter()
            .map(|bundle| bundle["manifestHash"].as_str().unwrap().to_owned())
            .collect();
        let signed = sign_access_event(
            &mut rng,
            &AccessEventSignInput {
                object_kind: "container",
                object_id: FOLDER,
                organization_id: ORG_ID,
                event_type: "container.rekey",
                previous_manifest_hash: leaf["manifestHash"].as_str(),
                dependency_manifest_hashes: &cited.into_iter().collect::<Vec<_>>(),
                body: &body,
                event_id: "00000000-0000-4000-8000-0000000000e7",
                signed_at: SIGNED_AT,
            },
            &eve.author,
        )
        .unwrap();
        let mut state = leaf["state"].clone();
        state["epoch"] = json!(state["epoch"].as_u64().unwrap() + 1);
        state["previousManifestHash"] = leaf["manifestHash"].clone();
        state["eventHash"] = json!(signed.event_hash);
        state["parentManifestHash"] = parent["manifestHash"].clone();
        state["containerKeyEpochId"] = json!(epoch_id);
        state["containerKeyPublicKey"] = json!(public_key);
        state["referencedPrincipalHeads"] = heads;
        let derived = derive_container_manifest_from_state(&state).unwrap();

        let parent_epoch_id = parent_level["containerKeyEpochId"].as_str().unwrap();
        let mut wraps = vec![
            build_container_parent_wrap(
                &mut rng,
                &epoch_id,
                &derived.manifest_hash,
                parent_level["containerId"].as_str().unwrap(),
                parent_epoch_id,
                parent_level["keyEpochHash"].as_str().unwrap(),
                parent["state"]["containerKeyPublicKey"].as_str().unwrap(),
                &SERVER_KEY,
            )
            .unwrap()
            .0,
        ];
        for grant in state["directGrants"].as_array().unwrap() {
            let (to, rng) = (&derived.manifest_hash, &mut rng);
            wraps.push(if grant["subjectType"] == "group" {
                build_container_group_wrap(rng, &epoch_id, to, group, &SERVER_KEY)
                    .unwrap()
                    .0
            } else {
                build_container_user_wrap(rng, &epoch_id, to, &alice.target, &SERVER_KEY)
                    .unwrap()
                    .0
            });
        }
        let mut history = vec![leaf.clone()];
        history.extend(
            level["containerManifestHistory"]
                .as_array()
                .unwrap()
                .clone(),
        );
        let next_level = build_speculative_kek_level(
            FOLDER,
            &derived.manifest_hash,
            &build_container_key_epoch_json(
                FOLDER,
                &epoch_id,
                epoch,
                &derived.manifest_hash,
                &signed.event_hash,
                Some(parent_epoch_id),
            ),
            epoch,
            &epoch_id,
            Some(parent_epoch_id),
            None,
            &wraps,
            &history,
        )
        .unwrap();
        let mut projection = folder.clone();
        *projection["path"]
            .as_array_mut()
            .unwrap()
            .last_mut()
            .unwrap() = json!({
            "event": { "body": body, "event": signed.event, "eventHash": signed.event_hash },
            "manifest": derived.manifest,
            "manifestHash": derived.manifest_hash,
            "state": derived.state,
        });
        *projection["containerKeks"]
            .as_array_mut()
            .unwrap()
            .last_mut()
            .unwrap() = next_level;
        Self {
            projection,
            keys: StringMap::from([(epoch_id, Zeroizing::new(SERVER_KEY))]),
        }
    }
}

/// What the server answers for `document` while its folder is at `folder`.
fn served(document: &SignedDocumentCreatePlan, folder: &Value) -> Value {
    let leaf = folder["path"].as_array().unwrap().last().unwrap();
    let level = folder["containerKeks"].as_array().unwrap().last().unwrap();
    let targets = json!([{
        "containerId": folder["containerId"],
        "containerManifestHash": leaf["manifestHash"],
        "containerKeyEpochId": level["containerKeyEpochId"],
        "containerKeyEpoch": level["containerKeyEpoch"],
    }]);
    let state = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": document.document_id,
        "organizationId": ORG_ID,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": document.event_hash,
        "linkedContainerIds": [folder["containerId"]],
    }))
    .unwrap();
    let mut bundle = document.request["contentKeyBundle"].clone();
    bundle["documentId"] = json!(document.document_id);
    json!({
        "documentId": document.document_id,
        "documentManifest": {
            "event": {
                "body": document.request["body"],
                "event": document.request["event"],
                "eventHash": document.event_hash,
            },
            "manifest": state.manifest,
            "manifestHash": state.manifest_hash,
            "state": state.state,
        },
        "authorizingContainerPaths": [folder],
        "linkedContainerPublicPaths": [],
        "contentKeyBundle": bundle,
        "documentKekTargets": {
            "linkSetManifestHash": document.manifest_hash,
            "documentKeyTargetHash": compute_document_content_key_target_hash(&targets).unwrap(),
            "targets": targets,
        },
    })
}

fn accepted(document: &SignedDocumentCreatePlan, request: &HttpRequest) -> Value {
    let body: Value = serde_json::from_slice(&request.body).unwrap();
    let sent = body["outgoingUpdates"].as_array().into_iter().flatten();
    json!({
        "documentId": document.document_id,
        "commitLsn": "0/0",
        "commitLsnMode": "untracked",
        "acceptedOutgoingUpdateIds": sent.map(|update| &update["id"]).collect::<Vec<_>>(),
        "contentKeyBundles": [],
        "updates": [],
        "pullPage": {
            "hasMore": false,
            "nextCursor": Value::Null,
            "throughUpdateCount": 0,
            "throughUpdateId": Value::Null,
        },
    })
}

impl Install {
    /// The server says that the folders and `document` changed, so the lane drops
    /// what it holds of them, as it does for every such event.
    pub(super) fn hear_of_a_change(&mut self, document: &SignedDocumentCreatePlan) {
        let folders = [FOLDER, CHILD].map(str::to_owned);
        self.lane.evict_container_projections(&folders.into());
        self.lane
            .evict_document_projections(&[document.document_id.clone()].into());
    }

    /// The lane syncs `document`, whose folder the server has at `folder`.
    /// Returns what it wrote.
    pub(super) fn sync(
        &mut self,
        document: &SignedDocumentCreatePlan,
        folder: &Value,
        pull_only: bool,
    ) -> (Vec<RecordedRequest>, Result<(), SyncError>) {
        let (answer, server) = (served(document, folder), &mut self.server);
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if request.method == HttpMethod::Get {
                server.send(request).unwrap()
            } else if request.url.ends_with("/documents/writer-projections/query") {
                encode_document_query_response(&answer)
            } else if request.url.ends_with("/query") {
                encode_container_query_response(&[folder])
            } else {
                json_resp(200, &accepted(document, request))
            }
        });
        let mut machine = DocumentSyncStepMachine::new("documents", LOCAL, &document.document_id)
            .with_pull_only(pull_only);
        let result = run_step_machine_blocking(
            &mut self.lane,
            &mut self.db,
            &mut authed_mock_client(&mut http, &CLOCK),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xED17),
            &mut HeldProjectionCitations::default(),
            SIGNED_AT,
            |deps, incoming| machine.step(deps, incoming),
        );
        (http.requests, result.map(drop))
    }

    /// The lane makes a document in the folder, which the server has at
    /// `folder`. Returns what it sent for it.
    pub(super) fn create_in(&mut self, folder: &Value) -> (Option<Value>, Result<(), SyncError>) {
        let server = &mut self.server;
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if request.method == HttpMethod::Get {
                server.send(request).unwrap()
            } else if request.url.ends_with("/query") {
                encode_container_query_response(&[folder])
            } else {
                json_resp(403, &json!({ "error": "kept what it was sent" }))
            }
        });
        let result = create_document_in_container(
            &mut self.lane,
            &mut self.db,
            &mut authed_mock_client(&mut http, &CLOCK),
            &mut SplitMixRng(0xCE4),
            &mut HeldProjectionCitations::default(),
            "documents",
            "local-later",
            FOLDER,
            None,
            SIGNED_AT,
        );
        let sent = http
            .requests
            .into_iter()
            .find(|it| it.url.ends_with("/documents"));
        (sent.and_then(|it| it.body), result.map(drop))
    }
}

pub(super) fn urls(requests: &[RecordedRequest]) -> Vec<&str> {
    requests.iter().map(|it| it.url.as_str()).collect()
}

/// The document key in `bundle`, if one of `keys` opens it.
pub(super) fn opened_key(
    bundle: &Value,
    document_id: &str,
    keys: &StringMap<Zeroizing<[u8; 32]>>,
) -> Option<Zeroizing<[u8; 32]>> {
    unwrap_document_dek_from_targets(
        document_id,
        u32::try_from(bundle["contentKeyEpoch"].as_u64()?).unwrap(),
        bundle["contentKeyCommitment"].as_str()?,
        bundle["targets"].as_array(),
        keys,
    )
    .unwrap()
}
