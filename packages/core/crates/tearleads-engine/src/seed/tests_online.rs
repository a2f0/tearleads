#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::identity_pins::{IdentityPinProvenance, VerifiedUserIdentity};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::admin::group_metadata::{GroupMetadataKey, decrypt_group_metadata};
use crate::admin::http::AdminHttpClient;
use crate::admin::policy_types::{
    MemberEncryptionTarget, OrganizationAuthorityDescriptor, PrincipalHeadRef,
    PrincipalProjectionEntry, PrincipalSigner, encode_organization_authority_descriptor,
    parse_organization_authority_descriptor,
};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::hex_lower;
use crate::sync::http::SessionContext;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::roster::RosterProvisioningContext;
use super::runner::{
    SeedContinuityOnlineInput, SeedContinuityOnlineReport, seed_continuity_online,
};
use super::tests_idempotency::{child_projection_from_create, updated_projection_from_mutation};
use super::tests_metadata_recovery::{FakeRegistrar, make_policy_snapshot};
use super::tests_online_resume::{
    doc_create_ack, handle_attachment_upload_http, handle_document_sync_ack,
};
use super::tests_roster_profiles::{build_multi_member_multi_grant_source, roster_entry_response};

pub(super) fn make_roster_ctx<'a>(
    rng: &mut TestRng,
    alice: &'a UserActor,
    owner_signing_private_key: &'a [u8],
    owner_proj: &'a PrincipalProjectionEntry,
    owner_enc_target: &'a MemberEncryptionTarget,
    group_metadata_key: GroupMetadataKey<'a>,
) -> RosterProvisioningContext<'a> {
    let family_snap = make_policy_snapshot(
        rng,
        "group",
        "grp-family",
        "{\"name\":\"Family\"}",
        owner_proj,
        owner_enc_target,
    );
    let member_snap = make_policy_snapshot(
        rng,
        "group",
        "grp-members",
        "{\"name\":\"Members\"}",
        owner_proj,
        owner_enc_target,
    );
    let admin_snap = make_policy_snapshot(
        rng,
        "group",
        "grp-admins",
        "{\"name\":\"Admins\"}",
        owner_proj,
        owner_enc_target,
    );
    let admin_head = admin_snap.head.clone();
    // Include an unlisted pre-existing group head to verify directory successor preserves it.
    let unlisted_head = PrincipalHeadRef {
        principal_type: "group".to_owned(),
        principal_id: "grp-preexisting".to_owned(),
        version: 2,
        key_epoch: 1,
        state_hash: hex_lower(&sha256_bytes(b"preexisting-v2")),
        key_fingerprint: hex_lower(&sha256_bytes(b"preexisting-key")),
    };
    let org_desc_ct = encode_organization_authority_descriptor(&OrganizationAuthorityDescriptor {
        organization_id: "org-1".to_owned(),
        admin_group_id: "grp-admins".to_owned(),
        member_group_id: "grp-members".to_owned(),
        group_heads: vec![
            admin_head.clone(),
            member_snap.head.clone(),
            family_snap.head.clone(),
            unlisted_head,
        ],
    })
    .unwrap();
    let mut org_policy = make_policy_snapshot(
        rng,
        "organization",
        "org-1",
        "{}",
        owner_proj,
        owner_enc_target,
    );
    org_policy.payload_ciphertext = org_desc_ct;
    let existing_custom = BTreeMap::from([("Family".to_owned(), family_snap)]);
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
            // The owner only: the seed has to remember each member that it registers.
            checkpoints: RecipientCheckpoints::knowing(vec![VerifiedUserIdentity {
                identity_trust_domain: "tearleads.test".to_owned(),
                organization_id: None,
                user_id: "alice".to_owned(),
                signing_public_key: encode_canonical_base64(&alice.author.signer_public_key),
                encapsulation_public_key: encode_canonical_base64(&alice.target.public_key),
                device_state_hash: alice.target.user_device_state_hash.clone(),
                provenance: IdentityPinProvenance::SelfPin,
            }]),
        },
        admin_group_id: "grp-admins",
        admin_group_head: admin_head,
        admin_group_policy: admin_snap,
        member_group_id: "grp-members",
        organization_policy: org_policy,
        member_group_policy: member_snap,
        existing_custom_groups: existing_custom,
        directory_users: Vec::new(),
        group_members: Vec::new(),
        known_member_targets: BTreeMap::new(),
        roster_profile_container_id: "ctr-roster",
        group_metadata_key: Some(group_metadata_key),
        signed_at: "2026-04-01T00:00:00.000Z",
    }
}

pub(super) struct StrictOnlineServer {
    pub(super) projections: BTreeMap<String, Value>,
    pub(super) share_count: usize,
    pub(super) shared_doc_cites_latest_manifest: bool,
}

fn assert_online_roster_and_manifest_invariants(
    report: SeedContinuityOnlineReport,
    registrar_calls: usize,
    admin_policies: &BTreeMap<String, Vec<Value>>,
    srv: &StrictOnlineServer,
    crypto: PureRustBulkCrypto,
    group_meta_key: &GroupMetadataKey<'_>,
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
    assert_eq!(roster_rep.roster_profiles_bound, 2);
    assert_eq!(registrar_calls, 2);
    let grp_create = &admin_policies["https://api.tearleads.test/organizations/org-1/groups"][0];
    let grp_pol = &grp_create["initialGroupPolicy"];
    assert!(grp_create["groupId"].as_str().is_some());
    let raw = grp_pol.to_string();
    assert!(!raw.contains("Medical") && !raw.contains("TWVkaWNhbA=="));
    let gid = grp_pol["state"]["principalId"].as_str().unwrap();
    let ct = grp_pol["encryptedPayload"]["ciphertext"].as_str().unwrap();
    assert_eq!(
        decrypt_group_metadata(&crypto, group_meta_key, gid, ct).unwrap(),
        "Medical"
    );
    let org_ct = grp_create["organizationPolicy"]["encryptedPayload"]["ciphertext"]
        .as_str()
        .unwrap();
    let next_desc = parse_organization_authority_descriptor(org_ct).unwrap();
    assert!(
        next_desc
            .group_heads
            .iter()
            .any(|h| h.principal_id == "grp-preexisting"),
        "organization directory successor dropped an unlisted pre-existing group head"
    );
    assert!(next_desc.group_heads.iter().any(|h| h.principal_id == gid));

    // Second admission into Members and Family must retain ALL 3 member envelopes.
    // Family also receives a 3rd policy commit when SharedDocs is granted to it.
    for (suffix, expected_commits) in [
        ("/groups/grp-members/policy-commit", 2_usize),
        ("/groups/grp-family/policy-commit", 3_usize),
    ] {
        let puts = admin_policies
            .iter()
            .find(|(url, _)| url.ends_with(suffix))
            .map(|(_, v)| v)
            .unwrap();
        assert_eq!(
            puts.len(),
            expected_commits,
            "expected {expected_commits} policy commits for {suffix}"
        );
        let final_envs = puts[1]["groupPolicy"]["memberEnvelopes"]
            .as_array()
            .unwrap();
        assert_eq!(
            final_envs.len(),
            3,
            "second commit to {suffix} dropped an earlier member envelope"
        );
        assert!(
            puts[1]["organizationPolicy"]["state"]["version"]
                .as_u64()
                .is_some()
        );
    }
    let med_puts = admin_policies
        .iter()
        .find(|(url, _)| url.ends_with(&format!("/groups/{gid}/policy-commit")))
        .map(|(_, v)| v)
        .unwrap();
    assert_eq!(med_puts.len(), 1);
    assert_eq!(srv.share_count, 2);
    assert!(srv.shared_doc_cites_latest_manifest);
}

pub(super) fn owner_roster_entries(
    alice: &UserActor,
) -> (PrincipalProjectionEntry, MemberEncryptionTarget) {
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

pub(super) fn make_admin_client<'a, H: tearleads_client::ports::HttpPort>(
    http: &'a mut H,
    clock: &'a FixedClock,
) -> AdminHttpClient<'a, H, FixedClock> {
    let mut client = AdminHttpClient::new("https://api.tearleads.test", http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: "alice".to_owned(),
            token: "tok-admin".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    client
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
    let user_targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let mutation_ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let (owner_proj, owner_enc_target) = owner_roster_entries(&alice);
    let (owner_key, meta_kek) = ([5_u8; 32], [9_u8; 32]);
    let group_meta_key = GroupMetadataKey {
        organization_id: "org-1",
        container_id: "ctr-root",
        container_key_epoch_id: "epoch-root-1",
        key_material: &meta_kek,
    };
    let mut roster_ctx = make_roster_ctx(
        &mut rng,
        &alice,
        &owner_key,
        &owner_proj,
        &owner_enc_target,
        group_meta_key,
    );

    let roster = make_root_plan(&mut rng, "org-1", "ctr-roster", &alice);
    let initial_projs = BTreeMap::from([
        ("ctr-root".to_owned(), root.writer_projection.clone()),
        ("ctr-roster".to_owned(), roster.writer_projection),
    ]);
    let srv = RefCell::new(StrictOnlineServer {
        projections: initial_projs.clone(),
        share_count: 0,
        shared_doc_cites_latest_manifest: false,
    });
    let admin_policies: RefCell<BTreeMap<String, Vec<Value>>> = RefCell::new(BTreeMap::new());
    let mut admin_http = DynamicMockHttp::new(|req: &HttpRequest| {
        handle_admin_policy_http(req, &srv, &admin_policies)
    });
    let mut admin_client = make_admin_client(&mut admin_http, &clock);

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
            epoch1_user_encryption_secret_key: &alice.kem_sk,
            mutation_ctx,
            container_projections: initial_projs,
            known_keks: StringMap::new(),
            existing_grants: Vec::new(),
            reference_date: Some("2026-04-01"),
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        },
        Some((&mut admin_client, &mut registrar, &mut roster_ctx)),
    )
    .unwrap();

    assert_online_roster_and_manifest_invariants(
        report,
        registrar.calls.len(),
        &admin_policies.borrow(),
        &srv.borrow(),
        crypto,
        &group_meta_key,
    );
}

pub(super) fn handle_admin_policy_http(
    req: &HttpRequest,
    srv: &RefCell<StrictOnlineServer>,
    admin_policies: &RefCell<BTreeMap<String, Vec<Value>>>,
) -> HttpResponse {
    if let Some(resp) = roster_entry_response(req) {
        return resp;
    }
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let mut acks: Vec<Value> = Vec::new();
    if let Some(muts) = body
        .pointer("/groupPolicy/containerMutations")
        .and_then(Value::as_array)
    {
        let mut server = srv.borrow_mut();
        for item in muts {
            acks.push(apply_container_share_mutation(item, &mut server));
        }
    }
    admin_policies
        .borrow_mut()
        .entry(req.url.clone())
        .or_default()
        .push(body);
    if acks.is_empty() {
        status_resp(200, &json!({ "ok": true }))
    } else {
        status_resp(
            200,
            &json!({ "groupPolicy": { "containerMutations": acks } }),
        )
    }
}

pub(super) fn handle_online_seed_http(
    req: &HttpRequest,
    srv: &mut StrictOnlineServer,
) -> HttpResponse {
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
        return status_resp(200, &apply_container_share_mutation(&body, srv));
    }
    if req.url.ends_with("/sync") && req.url.contains("/documents/") {
        return handle_document_sync_ack(req);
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

fn apply_container_share_mutation(body: &Value, srv: &mut StrictOnlineServer) -> Value {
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
    let ack = ack_from_mutation_request(body, Some(prev_state), kr_opt, None, None);
    let next_proj = updated_projection_from_mutation(&prev_proj, None, body, &ack, true);
    srv.projections.insert(cid, next_proj);
    srv.share_count += 1;
    ack
}
