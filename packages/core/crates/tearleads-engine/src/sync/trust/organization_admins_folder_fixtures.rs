//! A folder state that the server signs itself, and a lane that syncs a document
//! or makes one while the server has the folder in that state.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest};
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use crate::admin::policy_mutations::{SignPrincipalPolicyInput, sign_principal_policy_request};
use crate::admin::policy_mutations_ops::{
    InitialOrgPolicyInput, build_initial_organization_policy,
};
use crate::admin::policy_types::{
    OrganizationAuthorityDescriptor, PrincipalHeadRef, PrincipalSigner,
    SignedPrincipalPolicyOutput, encode_organization_authority_descriptor,
};
use crate::admin::tests::admin_group_commit_fixtures::SIGNED_AT;
use crate::admin::tests::admin_policy_tests::snapshot_from_output;
use crate::admin::tests::admin_roster_vouching_fixtures::{NOW_ISO, ORG_ID, RosterUser};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::keys::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::keys::crypto_kek::{
    ContainerKekKeyringWire, compute_container_kek_material_id,
    derive_container_kek_wrapping_key_pair, open_container_kek_keyring,
};
use crate::sync::mutations::plan_helpers::{SpeculativeKekLevelInput, build_speculative_kek_level};
use crate::sync::mutations::wraps::{
    build_container_group_wrap, build_container_parent_wrap, build_container_user_wrap,
};
use crate::sync::mutations::{
    AccessEventSignInput, GroupPrincipalPolicyRef, build_container_key_epoch_json,
    derive_container_manifest_from_state, derive_document_link_set_manifest_from_state,
    sign_access_event,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_doc_ops::{
    SignedDocumentCreatePlan, create_document_in_container,
};
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::CLOCK;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::steps::step_machine_repair_tests::seed_queued_doc;
use crate::sync::trust::organization_admins_tests::{FOLDER, Install};

pub(in crate::sync) const LOCAL: &str = "local-existing";
pub(in crate::sync) const CHILD: &str = "ctr-child";
/// The folder key that the server chose.
pub(in crate::sync) const SERVER_KEY: [u8; 32] = [0xE7; 32];

/// `folder` with a new key, signed by Eve. She uses what the server has: the
/// folder's public states, public keys, and her own account. She does not know
/// the folder's key, so the keyring that her state names does not exist.
pub(in crate::sync) struct SignedByEve {
    pub(in crate::sync) projection: Value,
    /// The server's folder key, by its epoch.
    pub(in crate::sync) keys: StringMap<Zeroizing<[u8; 32]>>,
}

impl SignedByEve {
    pub(in crate::sync) fn new(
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

        let wraps = wraps_for_everyone(
            &mut rng,
            &state,
            &derived.manifest_hash,
            parent_level,
            parent,
            alice,
            group,
        );
        let parent_epoch_id = parent_level["containerKeyEpochId"].as_str().unwrap();
        let mut history = vec![leaf.clone()];
        history.extend(
            level["containerManifestHistory"]
                .as_array()
                .unwrap()
                .clone(),
        );
        let key_epoch_json = build_container_key_epoch_json(
            FOLDER,
            &epoch_id,
            epoch,
            &derived.manifest_hash,
            &signed.event_hash,
            Some(parent_epoch_id),
        );
        let next_level = build_speculative_kek_level(&SpeculativeKekLevelInput {
            container_id: FOLDER,
            manifest_hash: &derived.manifest_hash,
            key_epoch: &key_epoch_json,
            key_epoch_num: epoch,
            key_epoch_id: &epoch_id,
            parent_key_epoch_id: Some(parent_epoch_id),
            keyring: None,
            wraps: &wraps,
            history: &history,
        })
        .unwrap();
        let mut projection = folder.clone();
        let leaf = json!({
            "event": { "body": body, "event": signed.event, "eventHash": signed.event_hash },
            "manifest": derived.manifest,
            "manifestHash": derived.manifest_hash,
            "state": derived.state,
        });
        for (list, newest) in [("path", leaf), ("containerKeks", next_level)] {
            *projection[list].as_array_mut().unwrap().last_mut().unwrap() = newest;
        }
        Self {
            projection,
            keys: StringMap::from([(epoch_id, Zeroizing::new(SERVER_KEY))]),
        }
    }
}

/// [`SERVER_KEY`] for the folder above and for everyone the folder is shared with.
fn wraps_for_everyone(
    rng: &mut SplitMixRng,
    state: &Value,
    manifest_hash: &str,
    parent_level: &Value,
    parent: &Value,
    alice: &UserActor,
    group: &GroupPrincipalPolicyRef,
) -> Vec<Value> {
    let epoch_id = state["containerKeyEpochId"].as_str().unwrap();
    let mut wraps = vec![
        build_container_parent_wrap(
            rng,
            epoch_id,
            manifest_hash,
            &crate::sync::mutations::ParentContainerWrapTarget {
                container_id: parent_level["containerId"].as_str().unwrap(),
                key_epoch_id: parent_level["containerKeyEpochId"].as_str().unwrap(),
                key_epoch_hash: parent_level["keyEpochHash"].as_str().unwrap(),
                public_key_b64: parent["state"]["containerKeyPublicKey"].as_str().unwrap(),
            },
            &SERVER_KEY,
        )
        .unwrap()
        .0,
    ];
    for grant in state["directGrants"].as_array().unwrap() {
        let wrap = if grant["subjectType"] == "group" {
            build_container_group_wrap(rng, epoch_id, manifest_hash, group, &SERVER_KEY)
                .map(|it| it.0)
        } else {
            build_container_user_wrap(rng, epoch_id, manifest_hash, &alice.target, &SERVER_KEY)
                .map(|it| it.0)
        };
        wraps.push(wrap.unwrap());
    }
    wraps
}

/// The folder keys in `rekey`, by epoch. `key` is the newest, which opens the rest.
pub(in crate::sync) fn keys_in(
    rekey: &Value,
    key: Zeroizing<[u8; 32]>,
) -> StringMap<Zeroizing<[u8; 32]>> {
    let text = |value: &Value, name: &str| value[name].as_str().unwrap().to_owned();
    let keyring = &rekey["keyring"];
    let wire = ContainerKekKeyringWire {
        version: 1,
        sealing_suite: text(keyring, "sealingSuite"),
        container_id: text(keyring, "containerId"),
        container_key_epoch_id: text(keyring, "containerKeyEpochId"),
        iv: text(keyring, "iv"),
        sealed: text(keyring, "sealed"),
    };
    let epoch = u32::try_from(rekey["keyEpoch"]["keyEpoch"].as_u64().unwrap()).unwrap();
    let mut keys = StringMap::new();
    for older in open_container_kek_keyring(&PureRustBulkCrypto, &wire, epoch, &key).unwrap() {
        let _ = keys.insert(older.container_key_epoch_id, older.key_material);
    }
    let _ = keys.insert(text(&rekey["keyEpoch"], "id"), key);
    keys
}

/// What the server answers for `document` while its folder is at `folder`.
pub(in crate::sync) fn served(document: &SignedDocumentCreatePlan, folder: &Value) -> Value {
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

pub(in crate::sync) fn accepted(
    document: &SignedDocumentCreatePlan,
    request: &HttpRequest,
) -> Value {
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
    /// Alice signs whatever `directory` says as the first policy of her organization,
    /// or as the one that follows the state with the hash `after`.
    pub(in crate::sync) fn sign_directory(
        &self,
        directory: &OrganizationAuthorityDescriptor,
        after: Option<&str>,
    ) -> SignedPrincipalPolicyOutput {
        let projection = [self.founder.projection("admin")];
        let first = snapshot_from_output(&self.directory, projection.to_vec(), Vec::new());
        let input = SignPrincipalPolicyInput {
            principal_type: "organization",
            principal_id: ORG_ID,
            version: after.map_or(1, |_| 2),
            prev_state_hash: after,
            key_epoch: 1,
            encapsulation_public_key: &first.encapsulation_public_key,
            key_fingerprint: &first.head.key_fingerprint,
            payload_ciphertext: &encode_organization_authority_descriptor(directory).unwrap(),
            external_authority: None,
            signed_at: NOW_ISO,
            projection: &projection,
            grants: &[],
            member_envelopes: &first.member_envelopes,
            container_mutations: None,
        };
        let signer = self.founder.root_signer();
        sign_principal_policy_request(&mut TestRng(76), &signer, &input, None).unwrap()
    }

    /// A document in `folder` that the lane has read and the user has edited.
    pub(in crate::sync) fn edit_a_document(&mut self, folder: &Value) -> SignedDocumentCreatePlan {
        let document = self.document_in(folder, 1);
        let update = "11111111-2222-4333-8444-5555555555e7";
        seed_queued_doc(&mut self.db, LOCAL, &document.document_id, update);
        self.sync(&document, folder, true).1.unwrap();
        document
    }

    /// The server says that the folders and `document` changed, so the lane drops
    /// what it holds of them, as it does for every such event.
    pub(in crate::sync) fn hear_of_a_change(&mut self, document: &SignedDocumentCreatePlan) {
        let folders = [FOLDER, CHILD].map(str::to_owned);
        self.lane.evict_container_projections(&folders.into());
        self.lane
            .evict_document_projections(&[document.document_id.clone()].into());
    }

    /// The lane syncs `document`, whose folder the server has at `folder`.
    /// Returns what it wrote.
    pub(in crate::sync) fn sync(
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
            &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
                &mut self.db,
                &mut authed_mock_client(&mut http, &CLOCK),
                &PureRustBulkCrypto,
                &mut SplitMixRng(0xED17),
                &mut HeldProjectionCitations::default(),
            ),
            SIGNED_AT,
            |deps, incoming| machine.step(deps, incoming),
        );
        (http.requests, result.map(drop))
    }

    /// The lane makes a document in the folder, which the server has at
    /// `folder`. Returns what it sent for it.
    pub(in crate::sync) fn create_in(
        &mut self,
        folder: &Value,
    ) -> (Option<Value>, Result<(), SyncError>) {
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
            crate::sync::runner::executor_doc_ops::CreateDocumentInContainerInput::for_test_doc(
                "local-later",
                FOLDER,
                SIGNED_AT,
            ),
        );
        let sent = http
            .requests
            .into_iter()
            .find(|it| it.url.ends_with("/documents"));
        (sent.and_then(|it| it.body), result.map(drop))
    }
}

pub(in crate::sync) fn urls(requests: &[RecordedRequest]) -> Vec<&str> {
    requests.iter().map(|it| it.url.as_str()).collect()
}

/// The document key in `bundle`, if one of `keys` opens it.
pub(in crate::sync) fn opened_key(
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

/// The first policy of an organization that `founder` made, signed with their key `signer`.
pub(in crate::sync) fn founded_with(
    signer: &PrincipalSigner<'_>,
    founder: &RosterUser,
    organization_id: &str,
    [admins, members]: [&PrincipalHeadRef; 2],
) -> SignedPrincipalPolicyOutput {
    build_initial_organization_policy(
        &mut TestRng(71),
        signer,
        &InitialOrgPolicyInput {
            organization_id,
            admin_group_id: &admins.principal_id,
            member_group_id: &members.principal_id,
            group_heads: &[admins.clone(), members.clone()],
            founder_projection: &founder.projection("admin"),
            founder_target: &founder.target(),
            signed_at: NOW_ISO,
        },
    )
    .unwrap()
}
