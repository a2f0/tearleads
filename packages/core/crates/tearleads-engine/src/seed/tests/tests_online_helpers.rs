//! Shared online HTTP mock handlers, container/document projection helpers,
//! and `SeedContinuityOnlineInput` fixture runners for `seed::tests_*`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpPort, HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort,
};
use tearleads_core::canonical::{
    KeyingHashDomain, StringMap, keying_domain_hash, parse_canonical_json,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::http::AdminHttpClient;
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::hex_lower;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerCreatePlan, SyncLanePorts, derive_document_link_set_manifest_from_state,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_test_helpers::{
    UserActor, ack_from_mutation_request, make_ctx, make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::refusals::{
    SeedSyncRefusalsOwnerRemoteResult, SeedSyncRefusalsRemoteInput, seed_sync_refusals_owner_remote,
};
use super::roster::{MemberRegistrar, RosterProvisioningContext};
use super::runner::{
    SeedContinuityOnlineInput, SeedContinuityOnlineReport, seed_continuity_online,
};
use super::spec::MemoryAssetSource;
use super::tests_doc_recovery::push_served_updates;
use super::tests_idempotency::{child_projection_from_create, updated_projection_from_mutation};
use super::tests_metadata_guards::{NoRoster, build_meta_doc_projection};
use super::tests_online_resume::{OnlineSeedActor, OnlineSeedRun, doc_create_ack};

pub(super) struct OnlineSeedEnv {
    pub(super) dir: TempTestDir,
    pub(super) clock: FixedClock,
    pub(super) alice: UserActor,
    pub(super) root: ContainerCreatePlan,
    pub(super) signing_key: [u8; 32],
}

impl OnlineSeedEnv {
    pub(super) fn actor(&self) -> OnlineSeedActor<'_> {
        OnlineSeedActor::new(
            &self.clock,
            &self.alice,
            &self.root.writer_projection,
            &self.signing_key,
        )
    }

    pub(super) fn open_seeded_db(
        &self,
        db_name: &str,
        db_seed: u8,
    ) -> (NativeSqliteConnection, MemoryBlobStore) {
        let mut db = open_chacha_db(&self.dir, db_name, db_seed);
        seed_container(&mut db, "ctr-root", "org-1", None, true);
        (db, MemoryBlobStore::new())
    }

    pub(super) fn run<'a, 'c, H: HttpPort>(
        &'a self,
        sync_client: &'a mut SyncHttpClient<'c, H, FixedClock>,
        rng: &'a mut TestRng,
        source: &'a mut MemoryAssetSource,
        held: &'a mut HeldProjectionCitations,
    ) -> OnlineSeedRun<'a, 'c, H> {
        OnlineSeedRun::new(sync_client, rng, source, held, self.actor())
    }
}

pub(super) struct OnlineSeedFixture {
    pub(super) env: OnlineSeedEnv,
    pub(super) rng: TestRng,
}

impl OnlineSeedFixture {
    pub(super) fn new(dir_name: &str, rng_seed: u8, signing_key: [u8; 32]) -> Self {
        let dir = TempTestDir::new(dir_name);
        let mut rng = TestRng(rng_seed);
        let clock = FixedClock(1_775_001_600_000);
        let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
        let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
        Self {
            env: OnlineSeedEnv {
                dir,
                clock,
                alice,
                root,
                signing_key,
            },
            rng,
        }
    }
}

pub(super) struct OnlineSeedPassOptions<'a, 'r, 'hc, 'rc, HA: HttpPort, M: MemberRegistrar> {
    pub(super) epoch1_key: &'a [u8],
    pub(super) container_projections: BTreeMap<String, Value>,
    pub(super) extra_signers: &'a [&'a UserActor],
    pub(super) roster: Option<(
        &'r mut AdminHttpClient<'hc, HA, FixedClock>,
        &'r mut M,
        &'r mut RosterProvisioningContext<'rc>,
    )>,
}

pub(super) fn run_online_seed_with_options<H: HttpPort, HA: HttpPort, M: MemberRegistrar>(
    db: &mut dyn StoragePort,
    blobs: &mut MemoryBlobStore,
    run: &mut OnlineSeedRun<'_, '_, H>,
    opts: OnlineSeedPassOptions<'_, '_, '_, '_, HA, M>,
) -> Result<SeedContinuityOnlineReport, SeedError> {
    let crypto = PureRustBulkCrypto;
    let caller_keys = run.actor.alice.caller_keys();
    let user_targets = StringMap::from([("user-alice".to_owned(), run.actor.alice.target.clone())]);
    let empty_groups = StringMap::new();
    let mut actors = Vec::with_capacity(1 + opts.extra_signers.len());
    actors.push(run.actor.alice);
    actors.extend_from_slice(opts.extra_signers);
    let signers = signer_keys_for(&actors);
    let mut lane = SyncLanePorts::new(db, run.sync_client, &crypto, run.rng, run.held);
    seed_continuity_online(
        &mut lane,
        blobs,
        run.actor.clock,
        run.source,
        SeedContinuityOnlineInput {
            organization_id: "org-1",
            root_id: "ctr-root",
            root_projection: run.actor.root_proj.clone(),
            signing_private_key: run.actor.signing_key,
            epoch1_user_encryption_secret_key: opts.epoch1_key,
            reference_date: Some("2026-04-01"),
            mutation_ctx: make_ctx(
                run.actor.alice,
                &caller_keys,
                &user_targets,
                &empty_groups,
                &signers,
            ),
            container_projections: opts.container_projections,
            known_keks: StringMap::new(),
            existing_grants: Vec::new(),
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        },
        opts.roster,
    )
}

pub(super) fn run_online_seed_pass<H: HttpPort>(
    db: &mut dyn StoragePort,
    blobs: &mut MemoryBlobStore,
    run: &mut OnlineSeedRun<'_, '_, H>,
    container_projections: BTreeMap<String, Value>,
) -> Result<SeedContinuityOnlineReport, SeedError> {
    let epoch1_key = run.actor.alice.kem_sk.clone();
    run_online_seed_with_options(
        db,
        blobs,
        run,
        OnlineSeedPassOptions {
            epoch1_key: &epoch1_key,
            container_projections,
            extra_signers: &[],
            roster: NoRoster::None,
        },
    )
}

pub(super) fn run_online_seed_with_signers<H: HttpPort>(
    db: &mut dyn StoragePort,
    blobs: &mut MemoryBlobStore,
    run: &mut OnlineSeedRun<'_, '_, H>,
    extra_signers: &[&UserActor],
) -> Result<SeedContinuityOnlineReport, SeedError> {
    let epoch1_key = run.actor.alice.kem_sk.clone();
    run_online_seed_with_options(
        db,
        blobs,
        run,
        OnlineSeedPassOptions {
            epoch1_key: &epoch1_key,
            container_projections: BTreeMap::new(),
            extra_signers,
            roster: NoRoster::None,
        },
    )
}

pub(super) fn extract_doc_id_from_url<'a>(url: &'a str, suffix: &str) -> &'a str {
    url.split("/documents/")
        .nth(1)
        .unwrap()
        .strip_suffix(suffix)
        .unwrap()
}

pub(super) fn handle_container_query_http(
    req: &HttpRequest,
    projections: &BTreeMap<String, Value>,
) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let cid = body["containerIds"][0].as_str().unwrap();
    encode_container_query_response(&[projections.get(cid).unwrap()])
}

pub(super) fn unavailable_doc_projection_response(doc_id: &str, error: &str) -> HttpResponse {
    status_resp(
        200,
        &json!({
            "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
            "results": [{
                "documentId": doc_id,
                "failure": { "status": 404, "code": "not_found", "error": error }
            }]
        }),
    )
}

pub(super) fn build_doc_link_set_manifest_bundle(req: &Value) -> (String, String, Value) {
    let ev = &req["event"];
    let body = &req["body"];
    let ev_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&serde_json::to_string(ev).unwrap()).unwrap(),
    ));
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": ev["objectId"],
        "organizationId": ev["organizationId"],
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": ev_hash,
        "linkedContainerIds": [body["containerId"]],
    }))
    .unwrap();
    let full = json!({
        "event": { "body": body, "event": ev, "eventHash": ev_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    (ev_hash, derived.manifest_hash, full)
}

pub(super) fn handle_create_container_with_meta_http(
    req: &HttpRequest,
    projections: &mut BTreeMap<String, Value>,
    doc_projections: Option<&mut BTreeMap<String, Value>>,
    conflict_error: Option<&str>,
) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let mut ctr_req = body["container"].clone();
    let cid = ctr_req["event"]["objectId"].as_str().unwrap().to_owned();
    if let Some(err_msg) = conflict_error
        && projections.contains_key(&cid)
    {
        return status_resp(409, &json!({ "code": "conflict", "error": err_msg }));
    }
    let parent_id = ctr_req["body"]["parentContainerId"]
        .as_str()
        .unwrap()
        .to_owned();
    let sys_slot = body.get("systemSlot").and_then(Value::as_str);
    let ctr_ack = ack_from_mutation_request(&ctr_req, None, None, Some(&parent_id), sys_slot);
    if let Some(slot) = sys_slot {
        ctr_req["body"]["systemSlot"] = json!(slot);
    }
    let parent_proj = projections.get(&parent_id).unwrap().clone();
    let child_proj = child_projection_from_create(&parent_proj, &ctr_req, &ctr_ack);
    if let Some(docs) = doc_projections {
        let (meta_id, meta_proj) =
            build_meta_doc_projection(&body["metadataDocument"], &child_proj);
        docs.insert(meta_id, meta_proj);
    }
    projections.insert(cid, child_proj);
    status_resp(
        201,
        &json!({
            "container": ctr_ack,
            "metadataDocument": doc_create_ack(&body["metadataDocument"]),
        }),
    )
}

pub(super) fn document_sync_pull_response(doc_id: &str, updates: &[Value]) -> HttpResponse {
    let through_id = updates
        .last()
        .and_then(|u| u.get("id"))
        .cloned()
        .unwrap_or(Value::Null);
    status_resp(
        200,
        &json!({
            "documentId": doc_id,
            "commitLsn": "0/16B3749",
            "commitLsnMode": "tracked",
            "acceptedOutgoingUpdateIds": [],
            "contentKeyBundles": [],
            "pullPage": {
                "hasMore": false,
                "nextCursor": Value::Null,
                "throughUpdateCount": updates.len(),
                "throughUpdateId": through_id,
            },
            "updates": updates,
        }),
    )
}

pub(super) fn handle_document_create_with_projection(
    body: &Value,
    projections: &BTreeMap<String, Value>,
    doc_projections: &mut BTreeMap<String, Value>,
    stored_updates: &mut BTreeMap<String, Vec<Value>>,
    conflict_error: Option<&str>,
) -> HttpResponse {
    let doc_id = body["event"]["objectId"].as_str().unwrap().to_owned();
    if let Some(err_msg) = conflict_error
        && doc_projections.contains_key(&doc_id)
    {
        return status_resp(409, &json!({ "code": "conflict", "error": err_msg }));
    }
    let cid = body["body"]["containerId"].as_str().unwrap();
    let ctr_proj = projections.get(cid).unwrap().clone();
    let (stored_id, doc_proj) = build_meta_doc_projection(body, &ctr_proj);
    doc_projections.insert(stored_id.clone(), doc_proj);
    if let Some(updates) = body
        .pointer("/initialSync/outgoingUpdates")
        .and_then(Value::as_array)
    {
        push_served_updates(stored_updates, &stored_id, updates);
    }
    status_resp(201, &doc_create_ack(body))
}

fn prev_state_and_keyring(prev_proj: &Value) -> (&Value, Option<&Value>) {
    let prev_state = &prev_proj["path"].as_array().unwrap().last().unwrap()["state"];
    let prev_kr = &prev_proj["containerKeks"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()["keyring"];
    (prev_state, (!prev_kr.is_null()).then_some(prev_kr))
}

pub(super) fn apply_container_move_http(
    body: &Value,
    projections: &mut BTreeMap<String, Value>,
) -> Value {
    let cid = body["event"]["objectId"].as_str().unwrap().to_owned();
    let prev_proj = projections.get(&cid).unwrap().clone();
    let (prev_state, kr_opt) = prev_state_and_keyring(&prev_proj);
    let ack = ack_from_mutation_request(body, Some(prev_state), kr_opt, None, None);
    let pid = body["body"]["parentContainerId"].as_str().unwrap();
    let target_parent = projections.get(pid).cloned();
    let next_proj =
        updated_projection_from_mutation(&prev_proj, target_parent.as_ref(), body, &ack, false);
    projections.insert(cid, next_proj);
    ack
}

pub(super) fn apply_container_share_http(
    body: &Value,
    projections: &mut BTreeMap<String, Value>,
) -> Value {
    let cid = body["event"]["objectId"].as_str().unwrap().to_owned();
    let prev_proj = projections.get(&cid).unwrap().clone();
    let (prev_state, kr_opt) = prev_state_and_keyring(&prev_proj);
    let ack = ack_from_mutation_request(body, Some(prev_state), kr_opt, None, None);
    let next_proj = updated_projection_from_mutation(&prev_proj, None, body, &ack, true);
    projections.insert(cid, next_proj);
    ack
}

pub(super) fn apply_container_rekey_http(
    body: &Value,
    projections: &mut BTreeMap<String, Value>,
) -> Value {
    let cid = body["event"]["objectId"].as_str().unwrap().to_owned();
    let prev_proj = projections.get(&cid).unwrap().clone();
    let prev_state = &prev_proj["path"].as_array().unwrap().last().unwrap()["state"];
    let ack = ack_from_mutation_request(body, Some(prev_state), None, None, None);
    let next_proj = updated_projection_from_mutation(&prev_proj, None, body, &ack, false);
    projections.insert(cid, next_proj);
    ack
}

pub(super) fn count_pending_attachments(db: &mut impl StoragePort) -> i64 {
    let res = db
        .exec(&SqlQuery {
            sql: r#"SELECT COUNT(*) FROM "document_pending_attachments""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    match res.rows.first().and_then(|r| r.columns.values().next()) {
        Some(SqlValue::Integer(n)) => *n,
        other => panic!("unexpected count result: {other:?}"),
    }
}

pub(super) struct OwnerRefusalsRunSpec<'a> {
    pub(super) owner: &'a UserActor,
    pub(super) root_projection: &'a Value,
    pub(super) trash_projection: &'a Value,
    pub(super) signing_private_key: &'a [u8; 32],
}

pub(super) fn run_owner_refusals_remote<H: HttpPort>(
    db: &mut dyn StoragePort,
    client: &mut SyncHttpClient<'_, H, FixedClock>,
    rng: &mut TestRng,
    held: &mut HeldProjectionCitations,
    spec: &OwnerRefusalsRunSpec<'_>,
) -> SeedSyncRefusalsOwnerRemoteResult {
    let crypto = PureRustBulkCrypto;
    let owner_keys = spec.owner.caller_keys();
    let owner_targets = StringMap::from([("user-owner".to_owned(), spec.owner.target.clone())]);
    let empty_groups = StringMap::new();
    let owner_signers = signer_keys_for(&[spec.owner]);
    seed_sync_refusals_owner_remote(
        db,
        client,
        &crypto,
        rng,
        held,
        SeedSyncRefusalsRemoteInput {
            organization_id: "org-owner",
            root_id: "ctr-root",
            root_projection: spec.root_projection.clone(),
            trash_projection: spec.trash_projection.clone(),
            signing_private_key: spec.signing_private_key,
            guide_text: None,
            mutation_ctx: make_ctx(
                spec.owner,
                &owner_keys,
                &owner_targets,
                &empty_groups,
                &owner_signers,
            ),
            known_keks: StringMap::new(),
        },
    )
    .unwrap()
}
