#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, StoragePort};
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::history::get_history_checkpoint;
use tearleads_core::canonical::StringMap;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{SyncLanePorts, derive_container_manifest_from_state};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, make_system_folder_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{SYNC_REFUSALS_NAMESPACE, derive_seed_local_id};
use super::refusals::{
    SeedReadOnlyCollaboratorInput, SeedReadOnlyCollaboratorResult,
    SeedSyncRefusalsOwnerRemoteResult, SeedSyncRefusalsRemoteInput,
    seed_read_only_collaborator_refusal_share, seed_sync_refusals_owner_remote,
};
use super::roster::{MemberRegistrar, RegisteredSeedMember};
use super::tests_online_resume::{doc_create_ack, handle_document_sync_ack};
use super::tests_refusals::seed_owner_trash_container;

struct RefusalServerState {
    projections: BTreeMap<String, Value>,
    calls: Vec<String>,
}

pub(super) fn child_projection_from_create(
    parent_proj: &Value,
    ctr_req: &Value,
    ack: &Value,
) -> Value {
    let ev = &ctr_req["event"];
    let body = &ctr_req["body"];
    let cid = ack["containerId"].as_str().unwrap();
    let org_id = ev["organizationId"].as_str().unwrap();
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1,
        "containerId": cid,
        "organizationId": org_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": ack["eventHash"],
        "parentContainerId": body["parentContainerId"],
        "parentManifestHash": body["parentManifestHash"],
        "metadataDocumentId": body["metadataDocumentId"],
        "systemSlot": ctr_req["body"].get("systemSlot").cloned().unwrap_or(Value::Null),
        "containerKeyEpochId": body["containerKeyEpochId"],
        "containerKeyPublicKey": body["containerKeyPublicKey"],
        "directGrants": body["directGrants"],
        "referencedPrincipalHeads": body["referencedPrincipalHeads"],
        "referencedUserDeviceHeads": body["referencedUserDeviceHeads"],
    }))
    .unwrap();
    let leaf_bundle = json!({
        "event": { "body": body, "event": ev, "eventHash": ack["eventHash"] },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let leaf_kek = json!({
        "containerId": cid,
        "accessManifestHash": derived.manifest_hash,
        "containerKeyEpoch": 1,
        "containerKeyEpochId": body["containerKeyEpochId"],
        "containerManifestHistory": [],
        "keyEpoch": ctr_req["keyEpoch"],
        "keyEpochHash": ack["containerKek"]["keyEpochHash"],
        "keyring": ctr_req["keyring"],
        "keyTargetHash": ack["containerKek"]["keyTargetHash"],
        "parentContainerKeyEpochId": ack["containerKek"]["parentContainerKeyEpochId"],
        "recipientTargets": Value::Null,
        "wraps": ctr_req["wraps"],
    });
    let mut path = parent_proj["path"].as_array().unwrap().clone();
    path.push(leaf_bundle);
    let mut keks = parent_proj["containerKeks"].as_array().unwrap().clone();
    keks.push(leaf_kek);
    json!({
        "containerId": cid,
        "organizationId": org_id,
        "path": path,
        "containerKeks": keks,
    })
}

fn build_next_kek_for_mutation(
    prev_state: &Value,
    prev_kek: &Value,
    hist: Vec<Value>,
    manifest_hash: &str,
    req: &Value,
    ack: &Value,
    is_share: bool,
) -> Value {
    if is_share {
        let mut k = prev_kek.clone();
        k["accessManifestHash"] = json!(manifest_hash);
        k["containerManifestHistory"] = Value::Array(hist);
        k["wraps"] = req["wraps"].clone();
        k["keyTargetHash"] = ack["containerKek"]["keyTargetHash"].clone();
        k["recipientTargets"] = Value::Null;
        k
    } else {
        json!({
            "containerId": prev_state["containerId"],
            "accessManifestHash": manifest_hash,
            "containerKeyEpoch": ack["containerKek"]["containerKeyEpoch"],
            "containerKeyEpochId": ack["containerKek"]["containerKeyEpochId"],
            "containerManifestHistory": hist,
            "keyEpoch": req["keyEpoch"],
            "keyEpochHash": ack["containerKek"]["keyEpochHash"],
            "keyring": req["keyring"],
            "keyTargetHash": ack["containerKek"]["keyTargetHash"],
            "parentContainerKeyEpochId": ack["containerKek"]["parentContainerKeyEpochId"],
            "recipientTargets": Value::Null,
            "wraps": req["wraps"],
        })
    }
}

fn merge_referenced_heads(base: &Value, singular: Option<&Value>, id_key: &str) -> Vec<Value> {
    let mut heads = base.as_array().cloned().unwrap_or_default();
    if let Some(head) = singular.filter(|h| !h.is_null()) {
        heads.retain(|h| h[id_key] != head[id_key]);
        heads.push(head.clone());
    }
    heads
}

pub(super) fn updated_projection_from_mutation(
    prev_proj: &Value,
    new_parent_proj: Option<&Value>,
    req: &Value,
    ack: &Value,
    is_share: bool,
) -> Value {
    let prev_path = prev_proj["path"].as_array().unwrap();
    let prev_keks = prev_proj["containerKeks"].as_array().unwrap();
    let prev_leaf = prev_path.last().unwrap();
    let prev_state = &prev_leaf["state"];
    let prev_kek = prev_keks.last().unwrap();
    let (ev, body) = (&req["event"], &req["body"]);

    let mut grants = prev_state["directGrants"].as_array().unwrap().clone();
    if is_share {
        let g = &body["grant"];
        grants.retain(|e| {
            !(e["subjectType"] == g["subjectType"] && e["subjectId"] == g["subjectId"])
        });
        grants.push(g.clone());
    }
    let parent_src = if new_parent_proj.is_some() {
        body
    } else {
        prev_state
    };
    let kek_src = if is_share { prev_state } else { body };
    let next_principal_heads = merge_referenced_heads(
        &prev_state["referencedPrincipalHeads"],
        is_share.then(|| &body["referencedPrincipalHead"]),
        "principalId",
    );
    let next_user_heads = merge_referenced_heads(
        &kek_src["referencedUserDeviceHeads"],
        is_share.then(|| &body["referencedUserDeviceHead"]),
        "userId",
    );
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1,
        "containerId": prev_state["containerId"],
        "organizationId": prev_state["organizationId"],
        "epoch": ack["manifestHead"]["epoch"],
        "previousManifestHash": prev_leaf["manifestHash"],
        "eventHash": ack["eventHash"],
        "parentContainerId": parent_src["parentContainerId"],
        "parentManifestHash": if body["parentManifestHash"].is_string() {
            &body["parentManifestHash"]
        } else {
            &parent_src["parentManifestHash"]
        },
        "metadataDocumentId": prev_state["metadataDocumentId"],
        "systemSlot": prev_state["systemSlot"],
        "containerKeyEpochId": kek_src["containerKeyEpochId"],
        "containerKeyPublicKey": kek_src["containerKeyPublicKey"],
        "directGrants": grants,
        "referencedPrincipalHeads": next_principal_heads,
        "referencedUserDeviceHeads": next_user_heads,
    }))
    .unwrap();
    let next_leaf = json!({
        "event": { "body": body, "event": ev, "eventHash": ack["eventHash"] },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let mut hist = vec![prev_leaf.clone()];
    if new_parent_proj.is_some()
        && let Some(old_parent) = prev_path.get(prev_path.len().saturating_sub(2))
    {
        hist.push(old_parent.clone());
    }
    hist.extend(
        prev_kek["containerManifestHistory"]
            .as_array()
            .unwrap()
            .iter()
            .cloned(),
    );
    let next_kek = build_next_kek_for_mutation(
        prev_state,
        prev_kek,
        hist,
        &derived.manifest_hash,
        req,
        ack,
        is_share,
    );
    let mut next_path = new_parent_proj.map_or_else(
        || prev_path[..prev_path.len() - 1].to_vec(),
        |p| p["path"].as_array().unwrap().clone(),
    );
    next_path.push(next_leaf);
    let mut next_keks = new_parent_proj.map_or_else(
        || prev_keks[..prev_keks.len() - 1].to_vec(),
        |p| p["containerKeks"].as_array().unwrap().clone(),
    );
    next_keks.push(next_kek);
    json!({
        "containerId": prev_proj["containerId"],
        "organizationId": prev_proj["organizationId"],
        "path": next_path,
        "containerKeks": next_keks,
    })
}

fn handle_idempotent_refusal_http(
    state: &RefCell<RefusalServerState>,
    req: &HttpRequest,
) -> HttpResponse {
    let mut st = state.borrow_mut();
    if req.url.ends_with("/containers/writer-projections/query") {
        st.calls.push("query-containers".to_owned());
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["containerIds"][0].as_str().unwrap();
        let proj = st.projections.get(cid).unwrap();
        return encode_container_query_response(&[proj]);
    }
    if req.url.ends_with("/containers/with-metadata-document") {
        st.calls.push("create-container".to_owned());
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let ctr_req = &body["container"];
        let parent_id = ctr_req["body"]["parentContainerId"].as_str().unwrap();
        let ctr_ack = ack_from_mutation_request(ctr_req, None, None, Some(parent_id), None);
        let cid = ctr_ack["containerId"].as_str().unwrap().to_owned();
        let parent_proj = st.projections.get(parent_id).unwrap().clone();
        let child_proj = child_projection_from_create(&parent_proj, ctr_req, &ctr_ack);
        st.projections.insert(cid, child_proj);
        return status_resp(
            201,
            &json!({
                "container": ctr_ack,
                "metadataDocument": doc_create_ack(&body["metadataDocument"]),
            }),
        );
    }
    if req.url.ends_with("/move") || req.url.ends_with("/share") {
        let is_share = req.url.ends_with("/share");
        st.calls.push(if is_share {
            "share-container".to_owned()
        } else {
            "move-container".to_owned()
        });
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["event"]["objectId"].as_str().unwrap().to_owned();
        let prev_proj = st.projections.get(&cid).unwrap().clone();
        let prev_state = &prev_proj["path"].as_array().unwrap().last().unwrap()["state"];
        let prev_kr = &prev_proj["containerKeks"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["keyring"];
        let kr_opt = (!prev_kr.is_null()).then_some(prev_kr);
        let ack = ack_from_mutation_request(&body, Some(prev_state), kr_opt, None, None);
        let target_parent = if is_share {
            None
        } else {
            let pid = body["body"]["parentContainerId"].as_str().unwrap();
            st.projections.get(pid).cloned()
        };
        let next_proj = updated_projection_from_mutation(
            &prev_proj,
            target_parent.as_ref(),
            &body,
            &ack,
            is_share,
        );
        st.projections.insert(cid, next_proj);
        return status_resp(200, &ack);
    }
    if req.url.ends_with("/sync") && req.url.contains("/documents/") {
        st.calls.push("sync-metadata".to_owned());
        return handle_document_sync_ack(req);
    }
    if req.url.ends_with("/documents") {
        st.calls.push("create-document".to_owned());
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(201, &doc_create_ack(&body));
    }
    panic!("unexpected scripted URL: {}", req.url);
}

struct IdemRefusalActors<'a> {
    owner: &'a UserActor,
    collab: &'a UserActor,
    root_proj: &'a Value,
    trash_proj: &'a Value,
    collab_root_proj: &'a Value,
}

struct IdemCollabRegistrar(UserActor);

impl MemberRegistrar for IdemCollabRegistrar {
    fn register_member(&mut self, _recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        Ok(RegisteredSeedMember {
            created: false,
            user_id: self.0.author.signer_user_id.clone(),
            organization_id: self.0.author.organization_id.clone(),
            device_id: self.0.author.signer_device_id.clone(),
            signing_public_key: self.0.author.signer_public_key.clone(),
            encapsulation_public_key: self.0.target.public_key.clone(),
            user_encryption_public_key: self.0.target.public_key.clone(),
            user_device_state_hash: self.0.target.user_device_state_hash.clone(),
            user_key_epoch: u64::from(self.0.target.user_key_epoch),
        })
    }
}

struct IdemRefusalStores<'a, S> {
    owner_db: &'a mut S,
    collab_db: &'a mut S,
    owner_held: &'a mut HeldProjectionCitations,
    collab_held: &'a mut HeldProjectionCitations,
}

impl<S: StoragePort> IdemRefusalStores<'_, S> {
    fn run_pass<H: tearleads_client::ports::HttpPort>(
        &mut self,
        client: &mut SyncHttpClient<'_, H, FixedClock>,
        rng: &mut TestRng,
        actors: &IdemRefusalActors<'_>,
        registrar: &mut IdemCollabRegistrar,
    ) -> (
        SeedSyncRefusalsOwnerRemoteResult,
        SeedReadOnlyCollaboratorResult,
    ) {
        let crypto = PureRustBulkCrypto;
        let empty_groups = StringMap::new();
        let owner_keys = actors.owner.caller_keys();
        let owner_targets =
            StringMap::from([("user-owner".to_owned(), actors.owner.target.clone())]);
        let owner_signers = signer_keys_for(&[actors.owner]);
        let owner_ctx = make_ctx(
            actors.owner,
            &owner_keys,
            &owner_targets,
            &empty_groups,
            &owner_signers,
        );
        let owner_res = seed_sync_refusals_owner_remote(
            self.owner_db,
            client,
            &crypto,
            rng,
            self.owner_held,
            SeedSyncRefusalsRemoteInput {
                organization_id: "org-owner",
                root_id: "ctr-root",
                root_projection: actors.root_proj.clone(),
                trash_projection: actors.trash_proj.clone(),
                signing_private_key: &[21_u8; 32],
                guide_text: None,
                mutation_ctx: owner_ctx,
                known_keks: StringMap::new(),
            },
        )
        .unwrap();
        let collab_keys = actors.collab.caller_keys();
        let collab_targets = StringMap::from([
            ("user-collab".to_owned(), actors.collab.target.clone()),
            ("user-owner".to_owned(), actors.owner.target.clone()),
        ]);
        let collab_signers = signer_keys_for(&[actors.collab]);
        let collab_ctx = make_ctx(
            actors.collab,
            &collab_keys,
            &collab_targets,
            &empty_groups,
            &collab_signers,
        );
        let mut collaborator_known_keks = StringMap::new();
        let mut collab_lane =
            SyncLanePorts::new(self.collab_db, client, &crypto, rng, self.collab_held);
        let collab_input = SeedReadOnlyCollaboratorInput {
            owner_signing_private_key: &[21_u8; 32],
            owner_target: &actors.owner.target,
            collab_root_id: "ctr-collab-root",
            collab_root_projection: actors.collab_root_proj,
            collab_signing_private_key: &[22_u8; 32],
            collab_mutation_ctx: &collab_ctx,
        };
        let collab_res = seed_read_only_collaborator_refusal_share(
            &mut collab_lane,
            registrar,
            &collab_input,
            &mut collaborator_known_keks,
        )
        .unwrap();
        (owner_res, collab_res)
    }
}

#[test]
fn remote_sync_refusals_owner_and_collaborator_are_idempotent_on_rerun() {
    let dir = TempTestDir::new("seed-refusals-remote-idem");
    let mut db = open_chacha_db(&dir, "idem.db", 81);
    let mut collab_db = open_chacha_db(&dir, "collab-idem.db", 85);
    let mut rng = TestRng(83);
    let clock = FixedClock(1_775_001_600_000);
    let owner = UserActor::new(&mut rng, "org-owner", "user-owner", "dev-owner");
    let collab = UserActor::new(&mut rng, "org-collab", "user-collab", "dev-collab");

    let root = make_root_plan(&mut rng, "org-owner", "ctr-root", &owner);
    let slot = super::deterministic::derive_organization_trash_system_slot("org-owner");
    let trash = make_system_folder_plan(&mut rng, &root, "ctr-trash", &slot, &owner);
    let collab_root = make_root_plan(&mut rng, "org-collab", "ctr-collab-root", &collab);
    seed_owner_trash_container(&mut db);
    seed_container(&mut collab_db, "ctr-collab-root", "org-collab", None, true);

    let initial_projs = BTreeMap::from([
        ("ctr-root".to_owned(), root.writer_projection.clone()),
        ("ctr-trash".to_owned(), trash.writer_projection.clone()),
        (
            "ctr-collab-root".to_owned(),
            collab_root.writer_projection.clone(),
        ),
    ]);
    let srv = RefCell::new(RefusalServerState {
        projections: initial_projs,
        calls: Vec::new(),
    });
    let mut http = DynamicMockHttp::new(|req| handle_idempotent_refusal_http(&srv, req));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut registrar = IdemCollabRegistrar(UserActor::new(
        &mut rng,
        "org-collab",
        "user-collab",
        "dev-collab",
    ));
    let mut owner_held = HeldProjectionCitations::default();
    let mut collab_held = HeldProjectionCitations::default();

    let actors = IdemRefusalActors {
        owner: &owner,
        collab: &collab,
        root_proj: &root.writer_projection,
        trash_proj: &trash.writer_projection,
        collab_root_proj: &collab_root.writer_projection,
    };
    let (first_owner, first_collab, second_owner, second_collab) = {
        let mut stores = IdemRefusalStores {
            owner_db: &mut db,
            collab_db: &mut collab_db,
            owner_held: &mut owner_held,
            collab_held: &mut collab_held,
        };
        let (first_owner, first_collab) =
            stores.run_pass(&mut client, &mut rng, &actors, &mut registrar);
        srv.borrow_mut().calls.clear();
        let (second_owner, second_collab) =
            stores.run_pass(&mut client, &mut rng, &actors, &mut registrar);
        (first_owner, first_collab, second_owner, second_collab)
    };

    assert_eq!(second_owner, first_owner);
    assert_eq!(second_collab, first_collab);
    let guide_local =
        derive_seed_local_id(&[21_u8; 32], SYNC_REFUSALS_NAMESPACE, "ctr-root/note/guide").unwrap();
    assert!(
        get_history_checkpoint(&mut db, "documents", &guide_local)
            .unwrap()
            .is_some()
    );
    assert!(
        get_document_projection(&mut db, &guide_local)
            .unwrap()
            .is_some()
    );
    let rerun_calls = srv.borrow().calls.clone();
    assert!(
        rerun_calls.iter().all(|c| c == "query-containers"),
        "expected only read-only projection queries on rerun, got: {rerun_calls:?}"
    );
}
