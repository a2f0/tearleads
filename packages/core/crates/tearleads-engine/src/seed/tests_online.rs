#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, RngPort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;

use crate::admin::http::AdminHttpClient;
use crate::admin::policy_mutations::wrap_principal_secret_for_members;
use crate::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, PrincipalHeadRef,
    PrincipalProjectionEntry, PrincipalSigner,
};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::hex_lower;
use crate::sync::http::SessionContext;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::seed_digest_bytes;
use super::roster::{MemberRegistrar, RegisteredSeedMember, RosterProvisioningContext};
use super::runner::{
    SeedContinuityOnlineInput, SeedContinuityOnlineReport, seed_continuity_online,
};
use super::spec::MemoryAssetSource;
use super::tests_idempotency::{child_projection_from_create, updated_projection_from_mutation};
use super::tests_online_resume::{doc_create_ack, handle_attachment_upload_http};

pub(super) fn build_mini_online_source() -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 8,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            { "id": "rosa", "fields": { "firstName": "Rosa", "lastName": "Diaz" } }
        ],
        "notes": [{ "text": "Welcome Note" }],
        "files": [{
            "kind": "pdf",
            "fields": { "title": "Receipt" },
            "attachments": [{ "file": "receipt.pdf", "mimeType": "application/pdf" }]
        }],
        "groups": [{ "name": "Family", "members": ["rosa"] }],
        "folders": [{
            "name": "SharedDocs",
            "grants": [{ "group": "Family", "access": "write" }],
            "notes": [{ "text": "Shared folder note" }]
        }]
    })
    .to_string();
    pack_online_source(seed_json)
}

fn build_multi_member_multi_grant_source() -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 8,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            { "id": "rosa", "fields": { "firstName": "Rosa", "lastName": "Diaz" } },
            { "id": "sam", "fields": { "firstName": "Sam", "lastName": "Chen" } }
        ],
        "notes": [{ "text": "Welcome Note" }],
        "files": [{
            "kind": "pdf",
            "fields": { "title": "Receipt" },
            "attachments": [{ "file": "receipt.pdf", "mimeType": "application/pdf" }]
        }],
        "groups": [
            { "name": "Family", "members": ["rosa", "sam"] },
            { "name": "Medical", "members": ["rosa"] }
        ],
        "folders": [{
            "name": "SharedDocs",
            "grants": [
                { "group": "Family", "access": "write" },
                { "group": "Medical", "access": "read" }
            ],
            "notes": [{ "text": "Shared folder note" }]
        }]
    })
    .to_string();
    pack_online_source(seed_json)
}

fn pack_online_source(seed_json: String) -> MemoryAssetSource {
    let pdf = b"%PDF-1.7-SEED-RECEIPT".to_vec();
    let expectations = r#"{"schemaVersion":1}"#.to_owned();
    let manifest = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": seed_digest_bytes(seed_json.as_bytes()) },
            { "path": "tearleads/expectations.json", "bytes": expectations.len(), "sha256": seed_digest_bytes(expectations.as_bytes()) },
            { "path": "tearleads/receipt.pdf", "bytes": pdf.len(), "sha256": seed_digest_bytes(&pdf) }
        ]
    })
    .to_string();
    let mut src = MemoryAssetSource::new();
    src.insert("manifest.json", manifest.into_bytes());
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert("tearleads/expectations.json", expectations.into_bytes());
    src.insert("tearleads/receipt.pdf", pdf);
    src
}

struct FakeRegistrar {
    rng: TestRng,
    calls: Vec<String>,
}

impl MemberRegistrar for FakeRegistrar {
    fn register_member(&mut self, recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        let idx = self.calls.len() + 1;
        self.calls.push(recovery_key.to_owned());
        let actor = UserActor::new(
            &mut self.rng,
            &format!("org-member-{idx}"),
            &format!("user-member-{idx}"),
            &format!("dev-member-{idx}"),
        );
        Ok(RegisteredSeedMember {
            created: true,
            user_id: actor.author.signer_user_id,
            organization_id: actor.author.organization_id,
            device_id: actor.author.signer_device_id,
            signing_public_key: actor.author.signer_public_key,
            encapsulation_public_key: actor.target.public_key,
            user_device_state_hash: actor.target.user_device_state_hash,
            user_key_epoch: u64::from(actor.target.user_key_epoch),
        })
    }
}

fn make_policy_snapshot(
    rng: &mut TestRng,
    principal_type: &str,
    principal_id: &str,
    payload_json: &str,
    owner_proj: &PrincipalProjectionEntry,
    owner_enc_target: &MemberEncryptionTarget,
) -> CurrentPrincipalPolicySnapshot {
    let mut seed = [0_u8; 64];
    rng.fill_bytes(&mut seed).unwrap();
    let (pk, sk) = ml_kem1024_keygen(&seed).unwrap();
    let envs = wrap_principal_secret_for_members(rng, &sk, std::slice::from_ref(owner_enc_target))
        .unwrap();
    CurrentPrincipalPolicySnapshot {
        head: PrincipalHeadRef {
            principal_type: principal_type.to_owned(),
            principal_id: principal_id.to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: hex_lower(&sha256_bytes(format!("{principal_id}-v1").as_bytes())),
            key_fingerprint: hex_lower(&sha256_bytes(&pk)),
        },
        encapsulation_public_key: encode_canonical_base64(&pk),
        payload_ciphertext: encode_canonical_base64(payload_json.as_bytes()),
        projection: vec![owner_proj.clone()],
        grants: Vec::new(),
        member_envelopes: envs,
    }
}

fn make_roster_ctx<'a>(
    rng: &mut TestRng,
    alice: &'a UserActor,
    owner_signing_private_key: &'a [u8],
    owner_proj: &'a PrincipalProjectionEntry,
    owner_enc_target: &'a MemberEncryptionTarget,
) -> RosterProvisioningContext<'a> {
    let mut existing_custom = BTreeMap::new();
    existing_custom.insert(
        "Family".to_owned(),
        make_policy_snapshot(
            rng,
            "group",
            "grp-family",
            "{\"name\":\"Family\"}",
            owner_proj,
            owner_enc_target,
        ),
    );
    RosterProvisioningContext {
        organization_id: "org-1",
        identity_trust_domain: "tearleads.test",
        owner_signing_private_key,
        owner_encryption_secret_key: Some(&alice.kem_sk),
        owner_projection: owner_proj,
        owner_encryption_target: owner_enc_target,
        signer: PrincipalSigner {
            user_id: "alice",
            device_id: "dev-a",
            signing_public_key: &alice.author.signer_public_key,
            signing_secret_key: &alice.author.signer_secret_key,
        },
        admin_group_id: "grp-admins",
        admin_group_head: PrincipalHeadRef {
            principal_type: "group".to_owned(),
            principal_id: "grp-admins".to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: hex_lower(&sha256_bytes(b"admins-v1")),
            key_fingerprint: hex_lower(&sha256_bytes(b"admins-key")),
        },
        member_group_id: "grp-members",
        organization_policy: make_policy_snapshot(
            rng,
            "organization",
            "org-1",
            "{}",
            owner_proj,
            owner_enc_target,
        ),
        member_group_policy: make_policy_snapshot(
            rng,
            "group",
            "grp-members",
            "{\"name\":\"Members\"}",
            owner_proj,
            owner_enc_target,
        ),
        existing_custom_groups: existing_custom,
        directory_users: Vec::new(),
        group_members: Vec::new(),
        known_member_targets: BTreeMap::new(),
        profile_document_ids: BTreeMap::new(),
        signed_at: "2026-04-01T00:00:00.000Z",
    }
}

struct StrictOnlineServer {
    projections: BTreeMap<String, Value>,
    share_count: usize,
    shared_doc_cites_latest_manifest: bool,
}

fn assert_online_roster_and_manifest_invariants(
    report: SeedContinuityOnlineReport,
    registrar_calls: usize,
    admin_policies: &BTreeMap<String, Vec<Value>>,
    srv: &StrictOnlineServer,
) {
    assert_eq!(report.documents_created, 5);
    assert_eq!(report.folders_created, 1);
    assert_eq!(report.grants_created, 2);
    assert_eq!(report.attachments_uploaded, 1);
    let roster_rep = report.roster.unwrap();
    assert_eq!(roster_rep.members, 2);
    assert_eq!(roster_rep.groups_created, 1);
    assert_eq!(roster_rep.member_group_additions, 2);
    assert_eq!(roster_rep.custom_group_additions, 2);
    assert_eq!(registrar_calls, 2);

    // Second admission into Members and Family must retain ALL 3 member envelopes.
    for suffix in [
        "/groups/grp-members/policies",
        "/groups/grp-family/policies",
    ] {
        let posts = admin_policies
            .iter()
            .find(|(url, _)| url.ends_with(suffix))
            .map(|(_, v)| v)
            .unwrap();
        assert_eq!(posts.len(), 2, "expected 2 policy commits for {suffix}");
        let final_envs = posts[1]["memberEnvelopes"].as_array().unwrap();
        assert_eq!(
            final_envs.len(),
            3,
            "second commit to {suffix} dropped an earlier member envelope"
        );
    }
    assert_eq!(srv.share_count, 2);
    assert!(srv.shared_doc_cites_latest_manifest);
}

fn owner_roster_entries(alice: &UserActor) -> (PrincipalProjectionEntry, MemberEncryptionTarget) {
    let proj = PrincipalProjectionEntry {
        user_id: "alice".to_owned(),
        role: "admin".to_owned(),
        identity_bundle_fingerprint: tearleads_core::identity::user_identity_bundle_fingerprint(
            "tearleads.test",
            "alice",
            &alice.author.signer_public_key,
            &alice.target.public_key,
        ),
    };
    let target = MemberEncryptionTarget {
        user_id: "alice".to_owned(),
        user_device_state_hash: alice.target.user_device_state_hash.clone(),
        user_key_epoch: 1,
        public_key: alice.target.public_key.clone(),
    };
    (proj, target)
}

#[test]
fn online_seeding_with_roster_group_share_documents_and_attachments_succeeds() {
    let dir = TempTestDir::new("seed-online-full");
    let mut db = open_chacha_db(&dir, "online.db", 31);
    let mut blobs = MemoryBlobStore::new();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(41);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    seed_container(&mut db, "ctr-root", "org-1", None, true);

    let caller_keys = alice.caller_keys();
    let mut user_targets = BTreeMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    let group_policies = BTreeMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let mutation_ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let (owner_proj, owner_enc_target) = owner_roster_entries(&alice);
    let owner_key = [5_u8; 32];
    let mut roster_ctx =
        make_roster_ctx(&mut rng, &alice, &owner_key, &owner_proj, &owner_enc_target);

    let admin_policies: RefCell<BTreeMap<String, Vec<Value>>> = RefCell::new(BTreeMap::new());
    let mut admin_http = DynamicMockHttp::new(|req: &HttpRequest| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        admin_policies
            .borrow_mut()
            .entry(req.url.clone())
            .or_default()
            .push(body);
        status_resp(200, &json!({ "ok": true }))
    });
    let mut admin_client =
        AdminHttpClient::new("https://api.tearleads.test", &mut admin_http, &clock).unwrap();
    admin_client
        .set_session(SessionContext {
            user_id: "alice".to_owned(),
            token: "tok-admin".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();

    let mut initial_projs = BTreeMap::new();
    initial_projs.insert("ctr-root".to_owned(), root.writer_projection.clone());
    let srv = RefCell::new(StrictOnlineServer {
        projections: initial_projs,
        share_count: 0,
        shared_doc_cites_latest_manifest: false,
    });
    let mut sync_http = DynamicMockHttp::new(|req: &HttpRequest| {
        handle_online_seed_http(req, &mut srv.borrow_mut())
    });
    let mut sync_client = authed_mock_client(&mut sync_http, &clock);
    let mut registrar = FakeRegistrar {
        rng: TestRng(99),
        calls: Vec::new(),
    };
    let mut source = build_multi_member_multi_grant_source();
    let mut held = HeldProjectionCitations::default();

    let report = seed_continuity_online(
        &mut db,
        &mut blobs,
        &mut sync_client,
        &crypto,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        SeedContinuityOnlineInput {
            organization_id: "org-1",
            root_id: "ctr-root",
            root_projection: root.writer_projection,
            signing_private_key: &owner_key,
            epoch1_user_encryption_secret_key: None,
            mutation_ctx,
            container_projections: BTreeMap::new(),
            known_keks: BTreeMap::new(),
            existing_grants: Vec::new(),
            reference_date: Some("2026-04-01"),
        },
        Some((&mut admin_client, &mut registrar, &mut roster_ctx)),
    )
    .unwrap();

    assert_online_roster_and_manifest_invariants(
        report,
        registrar.calls.len(),
        &admin_policies.borrow(),
        &srv.borrow(),
    );
}

fn handle_online_seed_http(req: &HttpRequest, srv: &mut StrictOnlineServer) -> HttpResponse {
    if req.url.ends_with("/containers/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["containerIds"][0].as_str().unwrap();
        let proj = srv.projections.get(cid).unwrap();
        return encode_container_query_response(&[proj]);
    }
    if req.url.ends_with("/containers/with-metadata-document") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let mut ctr_req = body["container"].clone();
        let parent_id = ctr_req["body"]["parentContainerId"]
            .as_str()
            .unwrap()
            .to_owned();
        let sys_slot = body.get("systemSlot").and_then(Value::as_str);
        let ctr_ack = ack_from_mutation_request(&ctr_req, None, None, Some(&parent_id), sys_slot);
        if let Some(slot) = sys_slot {
            ctr_req["body"]["systemSlot"] = json!(slot);
        }
        let cid = ctr_ack["containerId"].as_str().unwrap().to_owned();
        let parent_proj = srv.projections.get(&parent_id).unwrap().clone();
        let child_proj = child_projection_from_create(&parent_proj, &ctr_req, &ctr_ack);
        srv.projections.insert(cid, child_proj);
        return status_resp(
            201,
            &json!({
                "container": ctr_ack,
                "metadataDocument": doc_create_ack(&body["metadataDocument"]),
            }),
        );
    }
    if req.url.ends_with("/share") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["event"]["objectId"].as_str().unwrap().to_owned();
        let prev_proj = srv.projections.get(&cid).unwrap().clone();
        let prev_leaf = prev_proj["path"].as_array().unwrap().last().unwrap();
        let prev_mh = prev_leaf["manifestHash"].as_str().unwrap();
        assert_eq!(
            body["event"]["previousManifestHash"].as_str(),
            Some(prev_mh),
            "share_container signed against stale previousManifestHash"
        );
        let prev_state = &prev_leaf["state"];
        let prev_kr = &prev_proj["containerKeks"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["keyring"];
        let kr_opt = (!prev_kr.is_null()).then_some(prev_kr);
        let ack = ack_from_mutation_request(&body, Some(prev_state), kr_opt, None, None);
        let next_proj = updated_projection_from_mutation(&prev_proj, None, &body, &ack, true);
        srv.projections.insert(cid, next_proj);
        srv.share_count += 1;
        return status_resp(200, &ack);
    }
    if req.url.ends_with("/documents") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["body"]["containerId"].as_str().unwrap();
        let latest_mh = srv.projections.get(cid).unwrap()["path"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["manifestHash"]
            .as_str()
            .unwrap();
        assert_eq!(
            body["body"]["containerManifestHash"].as_str(),
            Some(latest_mh),
            "document create cited stale containerManifestHash for {cid}"
        );
        if srv.share_count == 2 && cid != "ctr-root" {
            srv.shared_doc_cites_latest_manifest = true;
        }
        return status_resp(201, &doc_create_ack(&body));
    }
    handle_attachment_upload_http(req)
}
