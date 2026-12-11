#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, RngPort};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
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
use crate::sync::mutations::derive_document_link_set_manifest_from_state;
use crate::sync::projections_wire::{
    HeldProjectionCitations, compute_access_manifest_bundle_digest,
    to_served_access_manifest_bundle,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{
    FixedClock, TempTestDir, TestRng, make_bind_ack_from_request, open_chacha_db, seed_container,
};

use super::SeedError;
use super::deterministic::seed_digest_bytes;
use super::roster::{MemberRegistrar, RegisteredSeedMember, RosterProvisioningContext};
use super::runner::{SeedContinuityOnlineInput, seed_continuity_online};
use super::spec::MemoryAssetSource;

pub(super) fn build_mini_online_source() -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 8,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            {
                "id": "rosa",
                "fields": { "firstName": "Rosa", "lastName": "Diaz" }
            }
        ],
        "notes": [
            { "text": "Welcome Note" }
        ],
        "files": [
            {
                "kind": "pdf",
                "fields": { "title": "Receipt" },
                "attachments": [
                    { "file": "receipt.pdf", "mimeType": "application/pdf" }
                ]
            }
        ],
        "groups": [
            { "name": "Family", "members": ["rosa"] }
        ],
        "folders": [
            {
                "name": "SharedDocs",
                "grants": [{ "group": "Family", "access": "write" }],
                "notes": [{ "text": "Shared folder note" }]
            }
        ]
    })
    .to_string();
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
        self.calls.push(recovery_key.to_owned());
        let actor = UserActor::new(&mut self.rng, "org-member-1", "user-rosa", "dev-rosa");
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

fn make_roster_ctx<'a>(
    rng: &mut TestRng,
    alice: &'a UserActor,
    owner_signing_private_key: &'a [u8],
    owner_proj: &'a PrincipalProjectionEntry,
    owner_enc_target: &'a MemberEncryptionTarget,
) -> RosterProvisioningContext<'a> {
    let mut org_seed = [0_u8; 64];
    rng.fill_bytes(&mut org_seed).unwrap();
    let (org_public_key, org_secret_key) = ml_kem1024_keygen(&org_seed).unwrap();
    let org_envs = wrap_principal_secret_for_members(
        rng,
        &org_secret_key,
        std::slice::from_ref(owner_enc_target),
    )
    .unwrap();
    let mut mem_seed = [0_u8; 64];
    rng.fill_bytes(&mut mem_seed).unwrap();
    let (member_public_key, member_secret_key) = ml_kem1024_keygen(&mem_seed).unwrap();
    let mem_envs = wrap_principal_secret_for_members(
        rng,
        &member_secret_key,
        std::slice::from_ref(owner_enc_target),
    )
    .unwrap();
    RosterProvisioningContext {
        organization_id: "org-1",
        identity_trust_domain: "tearleads.test",
        signer: PrincipalSigner {
            user_id: "alice",
            device_id: "dev-a",
            signing_public_key: &alice.author.signer_public_key,
            signing_secret_key: &alice.author.signer_secret_key,
        },
        owner_signing_private_key,
        owner_encryption_secret_key: Some(&alice.kem_sk),
        owner_projection: owner_proj,
        owner_encryption_target: owner_enc_target,
        admin_group_id: "grp-admins",
        admin_group_head: PrincipalHeadRef {
            principal_type: "group".to_owned(),
            principal_id: "grp-admins".to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: hex_lower(&sha256_bytes(b"admins-v1")),
            key_fingerprint: hex_lower(&sha256_bytes(&org_public_key)),
        },
        member_group_id: "grp-members",
        organization_policy: CurrentPrincipalPolicySnapshot {
            head: PrincipalHeadRef {
                principal_type: "organization".to_owned(),
                principal_id: "org-1".to_owned(),
                version: 1,
                key_epoch: 1,
                state_hash: hex_lower(&sha256_bytes(b"org-v1")),
                key_fingerprint: hex_lower(&sha256_bytes(&org_public_key)),
            },
            encapsulation_public_key: encode_canonical_base64(&org_public_key),
            payload_ciphertext: encode_canonical_base64(b"{}"),
            projection: vec![owner_proj.clone()],
            grants: Vec::new(),
            member_envelopes: org_envs,
        },
        member_group_policy: CurrentPrincipalPolicySnapshot {
            head: PrincipalHeadRef {
                principal_type: "group".to_owned(),
                principal_id: "grp-members".to_owned(),
                version: 1,
                key_epoch: 1,
                state_hash: hex_lower(&sha256_bytes(b"members-v1")),
                key_fingerprint: hex_lower(&sha256_bytes(&member_public_key)),
            },
            encapsulation_public_key: encode_canonical_base64(&member_public_key),
            payload_ciphertext: encode_canonical_base64(b"{\"name\":\"Members\"}"),
            projection: vec![owner_proj.clone()],
            grants: Vec::new(),
            member_envelopes: mem_envs,
        },
        existing_custom_groups: BTreeMap::new(),
        directory_users: Vec::new(),
        group_members: Vec::new(),
        known_member_targets: BTreeMap::new(),
        profile_document_ids: BTreeMap::new(),
        signed_at: "2026-04-01T00:00:00.000Z",
    }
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

    let owner_proj = PrincipalProjectionEntry {
        user_id: "alice".to_owned(),
        role: "admin".to_owned(),
        identity_bundle_fingerprint: tearleads_core::identity::user_identity_bundle_fingerprint(
            "tearleads.test",
            "alice",
            &alice.author.signer_public_key,
            &alice.target.public_key,
        ),
    };
    let owner_enc_target = MemberEncryptionTarget {
        user_id: "alice".to_owned(),
        user_device_state_hash: alice.target.user_device_state_hash.clone(),
        user_key_epoch: 1,
        public_key: alice.target.public_key.clone(),
    };
    let owner_key = [5_u8; 32];
    let mut roster_ctx =
        make_roster_ctx(&mut rng, &alice, &owner_key, &owner_proj, &owner_enc_target);

    let mut admin_http =
        DynamicMockHttp::new(|_req: &HttpRequest| status_resp(200, &json!({ "ok": true })));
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

    let mut container_states: BTreeMap<String, (Value, Value)> = BTreeMap::new();
    let mut sync_http = DynamicMockHttp::new(move |req: &HttpRequest| {
        handle_online_seed_http(req, &mut container_states)
    });
    let mut sync_client = authed_mock_client(&mut sync_http, &clock);
    let mut registrar = FakeRegistrar {
        rng: TestRng(99),
        calls: Vec::new(),
    };
    let mut source = build_mini_online_source();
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

    assert_eq!(report.documents_created, 4);
    assert_eq!(report.folders_created, 1);
    assert_eq!(report.grants_created, 1);
    assert_eq!(report.attachments_uploaded, 1);
    let roster_rep = report.roster.unwrap();
    assert_eq!(roster_rep.members, 1);
    assert_eq!(roster_rep.groups_created, 1);
    assert_eq!(roster_rep.member_group_additions, 1);
    assert_eq!(registrar.calls.len(), 1);
}

fn handle_online_seed_http(
    req: &HttpRequest,
    container_states: &mut BTreeMap<String, (Value, Value)>,
) -> HttpResponse {
    if req.url.ends_with("/containers/with-metadata-document") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let ctr_req = &body["container"];
        let parent_id = ctr_req["body"]["parentContainerId"].as_str();
        let sys_slot = ctr_req["body"]["systemSlot"].as_str();
        let ctr_ack = ack_from_mutation_request(ctr_req, None, None, parent_id, sys_slot);
        let cid = ctr_ack["containerId"].as_str().unwrap().to_owned();
        let ev_str = serde_json::to_string(&ctr_req["event"]).unwrap();
        let ev_hash = hex_lower(&keying_domain_hash(
            KeyingHashDomain::AccessEvent,
            &parse_canonical_json(&ev_str).unwrap(),
        ));
        let state = json!({
            "version": 1,
            "containerId": cid,
            "organizationId": ctr_req["event"]["organizationId"],
            "epoch": 1,
            "previousManifestHash": Value::Null,
            "eventHash": ev_hash,
            "parentContainerId": ctr_req["body"]["parentContainerId"],
            "parentManifestHash": ctr_req["body"]["parentManifestHash"],
            "metadataDocumentId": ctr_req["body"]["metadataDocumentId"],
            "systemSlot": ctr_req["body"]["systemSlot"],
            "containerKeyEpochId": ctr_req["body"]["containerKeyEpochId"],
            "containerKeyPublicKey": ctr_req["body"]["containerKeyPublicKey"],
            "directGrants": ctr_req["body"]["directGrants"],
            "referencedPrincipalHeads": ctr_req["body"]["referencedPrincipalHeads"],
            "referencedUserDeviceHeads": ctr_req["body"]["referencedUserDeviceHeads"],
        });
        container_states.insert(cid, (state, ctr_req["keyring"].clone()));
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
        let cid = body["event"]["objectId"].as_str().unwrap();
        let (prev_state, prev_kr) = container_states.get(cid).unwrap();
        let kr_opt = (!prev_kr.is_null()).then_some(prev_kr);
        return status_resp(
            200,
            &ack_from_mutation_request(&body, Some(prev_state), kr_opt, None, None),
        );
    }
    if req.url.ends_with("/documents") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(201, &doc_create_ack(&body));
    }
    handle_attachment_upload_http(req)
}

pub(super) fn handle_attachment_upload_http(req: &HttpRequest) -> HttpResponse {
    if req.url.ends_with("/blobs/stages/multipart") {
        let p: Value = serde_json::from_slice(&req.body).unwrap();
        let fp0 = &p["firstParts"][0];
        return status_resp(
            201,
            &json!({
                "stageId": "stage-seed-1",
                "uploadId": "upload-seed-1",
                "organizationId": p["organizationId"],
                "byteLength": p["byteLength"],
                "sha256": p["sha256"],
                "expiresAt": "2026-04-02T00:00:00.000Z",
                "uploadedParts": [],
                "partUploads": [{
                    "partNumber": 1,
                    "byteLength": fp0["byteLength"],
                    "contentMd5": fp0["contentMd5"],
                    "source": {
                        "kind": "signed-url",
                        "url": "https://upload.tearleads.test/part/1",
                        "expiresAt": "2026-04-01T01:00:00.000Z",
                    },
                }],
            }),
        );
    }
    if req.url.contains("upload.tearleads.test/part/") {
        return HttpResponse {
            status: 200,
            headers: vec![tearleads_client::ports::HttpHeader {
                name: "ETag".to_owned(),
                value: "\"etag-part-1\"".to_owned(),
            }],
            body: Vec::new(),
        };
    }
    if req.url.ends_with("/complete") {
        return status_resp(200, &json!({ "ok": true }));
    }
    if req.url.ends_with("/attachment-bindings") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let blob_id = req
            .url
            .split("/blobs/")
            .nth(1)
            .unwrap()
            .split('/')
            .next()
            .unwrap();
        return status_resp(201, &make_bind_ack_from_request(&body, blob_id));
    }
    panic!("unexpected scripted URL in online seed test: {}", req.url);
}

pub(super) fn doc_create_ack(req: &Value) -> Value {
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
    let digest =
        compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&full).unwrap())
            .unwrap();
    let mut ack = json!({
        "id": ev["objectId"],
        "bundleDigest": digest,
        "contentKeyEpoch": 1,
        "eventHash": ev_hash,
        "manifestHash": derived.manifest_hash,
        "targetHash": req["contentKeyBundle"]["targetHash"],
        "createdAt": "2026-04-01T00:00:00.000Z",
    });
    if let Some(updates) = req
        .get("initialSync")
        .and_then(|s| s.get("outgoingUpdates"))
        .and_then(Value::as_array)
    {
        let ids: Vec<Value> = updates.iter().map(|u| u["id"].clone()).collect();
        ack["initialSync"] = json!({
            "acceptedOutgoingUpdateIds": ids,
            "commitLsn": "0/16B3748",
        });
    }
    ack
}
