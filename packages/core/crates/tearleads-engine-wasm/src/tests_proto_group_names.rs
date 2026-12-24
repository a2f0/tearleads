//! `OpenGroupName`, with explicit and installed caller keys.

use std::collections::HashMap;

use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::admin::group_metadata::{GroupMetadataKey, encrypt_group_metadata};
use tearleads_engine::admin::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, PrincipalSigner, build_initial_group_policy,
    build_initial_organization_policy,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_proto::engine::v1::{
    OpenGroupNameRequest, OpenGroupNameResponse, SyncAuthorCredentials, SyncCallerUnwrapKeys,
    SyncInstallCredentialsResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::tests_proto_containers::TestRes;
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_proto_sync_unwrap::{
    CONTAINER_ID, ENROLLED_DEV_ID, KekFixture, build_kek_fixture, full_credentials_request,
    init_sync, sync_rpc,
};
use crate::tests_remote_org_groups::{ORG_ID, cache_policy};
use crate::tests_remote_org_mutations::gen_keys;

#[path = "tests_group_names_root.rs"]
mod root;

const GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";
const ADMIN_ID: &str = "33333333-3333-4333-8333-333333333333";
const MEMBER_ID: &str = "44444444-4444-4444-8444-444444444444";
const CUSTOM_MEMBERS_ID: &str = "55555555-5555-4555-8555-555555555555";
const NOW_ISO: &str = "2026-04-01T12:00:00.000Z";

impl KekFixture {
    fn by_user(&self) -> SyncCallerUnwrapKeys {
        SyncCallerUnwrapKeys {
            user_secret_keys_by_fingerprint: HashMap::from([(
                self.user_fp.clone(),
                self.user_sk.clone(),
            )]),
            group_secret_keys_by_epoch_id: HashMap::new(),
        }
    }

    fn by_group(&self) -> SyncCallerUnwrapKeys {
        SyncCallerUnwrapKeys {
            user_secret_keys_by_fingerprint: HashMap::new(),
            group_secret_keys_by_epoch_id: HashMap::from([(
                self.group_epoch_id.clone(),
                self.group_sk.clone(),
            )]),
        }
    }
}

struct CachedOrg {
    org: Option<(serde_json::Value, String)>,
    hashes: HashMap<String, String>,
}

/// Caches a group policy that carries `payload_ciphertext`, as verifying its
/// history does, and returns its state hash.
fn cache_group(h: &ProtoHarness, payload_ciphertext: &str) -> TestRes<String> {
    let cached = cache_org_with_groups(h, &[(GROUP_ID, payload_ciphertext)], false)?;
    Ok(cached.hashes[GROUP_ID].clone())
}

fn seal_group_name_for(
    h: &ProtoHarness,
    fx: &KekFixture,
    group_id: &str,
    epoch_id: &str,
    key: &[u8],
    name: &str,
) -> TestRes<String> {
    assert_eq!(fx.kek.len(), key.len());
    Ok(encrypt_group_metadata(
        &PureRustBulkCrypto,
        &mut HostRng::new(&h.host),
        &GroupMetadataKey {
            organization_id: ORG_ID,
            container_id: CONTAINER_ID,
            container_key_epoch_id: epoch_id,
            key_material: key.try_into()?,
        },
        group_id,
        name,
    )?)
}

/// "Family", sealed with `key` as the container key of the epoch `epoch_id`.
fn seal_name(h: &ProtoHarness, fx: &KekFixture, epoch_id: &str, key: &[u8]) -> TestRes<String> {
    seal_group_name_for(h, fx, GROUP_ID, epoch_id, key, "Family")
}

fn name_request(
    group_id: &str,
    state_hash: &str,
    projection_json: Option<String>,
    caller_keys: Option<SyncCallerUnwrapKeys>,
) -> OpenGroupNameRequest {
    OpenGroupNameRequest {
        organization_id: ORG_ID.to_owned(),
        group_id: group_id.to_owned(),
        state_hash: state_hash.to_owned(),
        projection_json,
        caller_keys,
    }
}

fn pin_org_policy(h: &ProtoHarness, org_json: &serde_json::Value, org_hash: &str) -> TestRes<()> {
    cache_policy(&h.host, org_json);
    let _ = advance_principal_policy_checkpoint(
        &mut HostStoragePort::new(&h.host),
        "organization",
        ORG_ID,
        ORG_ID,
        1,
        org_hash,
        NOW_ISO,
    )?;
    Ok(())
}

/// The page keeps "unreadable" for good, so a key that may still come must not
/// look like a name that does not open with it.
#[test]
fn a_missing_key_is_told_apart_from_a_name_that_does_not_open() -> TestRes<()> {
    let unreadable = "[group_name_unreadable]";
    for (epoch, key, has_key, reason) in [
        (None, [9; 32], true, unreadable),
        (None, [9; 32], false, "KEK target unreachable"),
        (
            Some("a-later-epoch"),
            [9; 32],
            true,
            "KEK target unreachable",
        ),
    ] {
        let mut h = ProtoHarness::open_migrated()?;
        init_sync(&mut h)?;
        let fx = build_kek_fixture(&h.host)?;
        let sealed = seal_name(&h, &fx, epoch.unwrap_or(&fx.epoch_id), &key)?;
        let request = OpenGroupNameRequest {
            organization_id: ORG_ID.to_owned(),
            group_id: GROUP_ID.to_owned(),
            state_hash: cache_group(&h, &sealed)?,
            projection_json: Some(fx.projection.to_string()),
            caller_keys: has_key.then(|| fx.by_user()),
        };
        let rpc = sync_rpc("OpenGroupName");
        let message = h.expect_err_message(&rpc, &request, ErrorCode::Internal)?;
        assert!(message.contains(reason), "{message}");
        assert_eq!(message.contains(unreadable), reason == unreadable);
    }
    Ok(())
}

/// A container that came damaged says nothing about the name, so the page reads it again.
#[test]
fn a_name_opens_after_a_container_that_did_not() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    init_sync(&mut h)?;
    let fx = build_kek_fixture(&h.host)?;
    let sealed = seal_name(&h, &fx, &fx.epoch_id, &fx.kek)?;
    let mut damaged = fx.projection.clone();
    damaged["path"] = serde_json::json!([]);
    let mut request = OpenGroupNameRequest {
        organization_id: ORG_ID.to_owned(),
        group_id: GROUP_ID.to_owned(),
        state_hash: cache_group(&h, &sealed)?,
        projection_json: Some(damaged.to_string()),
        caller_keys: Some(fx.by_user()),
    };
    let rpc = sync_rpc("OpenGroupName");
    let message = h.expect_err_message(&rpc, &request, ErrorCode::Internal)?;
    assert!(message.contains("must match containerKeks"), "{message}");
    assert!(!message.contains("[group_name_unreadable]"), "{message}");

    request.projection_json = Some(fx.projection.to_string());
    let opened: OpenGroupNameResponse = h.call(&rpc, &request)?;
    assert_eq!(opened.name, "Family");
    Ok(())
}

#[test]
fn a_group_name_opens_from_the_policy_the_engine_verified() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    init_sync(&mut h)?;
    let fx = build_kek_fixture(&h.host)?;
    let rpc = sync_rpc("OpenGroupName");
    let sealed = seal_name(&h, &fx, &fx.epoch_id, &fx.kek)?;
    let state_hash = cache_group(&h, &sealed)?;
    let request = |caller_keys| OpenGroupNameRequest {
        organization_id: ORG_ID.to_owned(),
        group_id: GROUP_ID.to_owned(),
        state_hash: state_hash.clone(),
        projection_json: Some(fx.projection.to_string()),
        caller_keys,
    };
    for caller_keys in [fx.by_user(), fx.by_group()] {
        let opened: OpenGroupNameResponse = h.call(&rpc, &request(Some(caller_keys)))?;
        assert_eq!(opened.name, "Family");
    }

    let mut stale = request(Some(fx.by_user()));
    stale.state_hash = "0".repeat(64);
    let mut other_organization = request(Some(fx.by_user()));
    other_organization.organization_id = "other-org".to_owned();
    let mut no_container = request(Some(fx.by_user()));
    no_container.projection_json = None;
    for (refused, reason) in [
        (stale, "missing or stale"),
        (other_organization, "scope does not match"),
        (no_container, "KEK target unreachable"),
    ] {
        let message = h.expect_err_message(&rpc, &refused, ErrorCode::Internal)?;
        assert!(message.contains(reason), "{message}");
        // What was sealed for another organization stays so.
        let is_final = message.contains("[group_name_unreadable]");
        assert_eq!(is_final, reason == "scope does not match", "{message}");
    }

    // With no keys of its own, a request falls back to the installed ones.
    h.expect_err(&rpc, &request(None), ErrorCode::Internal)?;
    let (sign_pub, sign_secret) = ml_dsa87_keygen(&[0x55; 32])?;
    let install = full_credentials_request(
        &fx,
        SyncAuthorCredentials {
            organization_id: "org-1".to_owned(),
            signer_user_id: "alice".to_owned(),
            signer_device_id: Some(ENROLLED_DEV_ID.to_owned()),
            use_enrolled_device_signer: false,
            signer_public_key: Some(sign_pub.clone()),
            signer_secret_key: Some(sign_secret),
        },
        vec!["alice".to_owned()],
        vec!["alice".to_owned()],
        sign_pub,
    );
    let _: SyncInstallCredentialsResponse =
        h.call(&sync_rpc("SyncInstallCredentials"), &install)?;
    let opened: OpenGroupNameResponse = h.call(&rpc, &request(None))?;
    assert_eq!(opened.name, "Family");
    Ok(())
}

/// Caches a verified organization directory and its groups, pinning the
/// organization checkpoint when `pin_org` is true.
fn cache_org_with_groups(
    h: &ProtoHarness,
    groups: &[(&str, &str)],
    pin_org: bool,
) -> TestRes<CachedOrg> {
    let alice = gen_keys(0x57);
    let (member, target) = alice.group_member("alice", "admin");
    alice.verify_as(&h.host, "alice");
    let checkpoints =
        RecipientCheckpoints::load_with_identities(&mut HostStoragePort::new(&h.host))?;
    let signer = PrincipalSigner {
        user_id: "alice",
        device_id: "root",
        signing_public_key: &alice.verify_key,
        signing_secret_key: &alice.sign_key,
        checkpoints,
    };
    let mut heads = Vec::with_capacity(groups.len());
    let mut hashes = HashMap::with_capacity(groups.len());
    for &(group_id, payload_ciphertext) in groups {
        let built = build_initial_group_policy(
            &mut HostRng::new(&h.host),
            &signer,
            &InitialGroupPolicyInput {
                group_id,
                payload_ciphertext,
                initial_projection: std::slice::from_ref(&member),
                initial_member_targets: std::slice::from_ref(&target),
                initial_grants: &[],
                external_authority: None,
                signed_at: NOW_ISO,
            },
        )?;
        cache_policy(&h.host, &built.request_json);
        let _ = hashes.insert(group_id.to_owned(), built.head.state_hash.clone());
        heads.push(built.head);
    }
    if !(hashes.contains_key(ADMIN_ID) && hashes.contains_key(MEMBER_ID)) {
        return Ok(CachedOrg { org: None, hashes });
    }
    let org = build_initial_organization_policy(
        &mut HostRng::new(&h.host),
        &signer,
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: ADMIN_ID,
            member_group_id: MEMBER_ID,
            group_heads: &heads,
            founder_projection: &member,
            founder_target: &target,
            signed_at: NOW_ISO,
        },
    )?;
    if pin_org {
        pin_org_policy(h, &org.request_json, &org.head.state_hash)?;
    }
    Ok(CachedOrg {
        org: Some((org.request_json, org.head.state_hash)),
        hashes,
    })
}

#[test]
fn a_builtin_group_name_requires_matching_verified_org_role() -> TestRes<()> {
    let admins_payload =
        encode_canonical_base64(br#"{"format":"group-metadata-v1","role":"admins"}"#);
    let members_payload =
        encode_canonical_base64(br#"{"format":"group-metadata-v1","role":"members"}"#);
    let rpc = sync_rpc("OpenGroupName");
    let empty_proj = Some("{}".to_owned());

    // Without a verified organization directory, a built-in role marker is
    // refused transiently so it can succeed once the organization policy loads.
    let mut unpinned = ProtoHarness::open_migrated()?;
    let unpinned_org = cache_org_with_groups(
        &unpinned,
        &[(ADMIN_ID, &admins_payload), (MEMBER_ID, &members_payload)],
        false,
    )?;
    let (org_json, org_hash) = unpinned_org.org.ok_or("missing organization policy")?;
    let member_req = name_request(
        MEMBER_ID,
        &unpinned_org.hashes[MEMBER_ID],
        empty_proj.clone(),
        None,
    );
    let waiting = unpinned.expect_err_message(&rpc, &member_req, ErrorCode::Internal)?;
    assert!(waiting.contains("missing or stale"), "{waiting}");
    assert!(!waiting.contains("[group_name_unreadable]"), "{waiting}");

    // Once the organization policy is cached and pinned, the same request opens.
    pin_org_policy(&unpinned, &org_json, &org_hash)?;
    let opened: OpenGroupNameResponse = unpinned.call(&rpc, &member_req)?;
    assert_eq!(opened.name, "Members");

    // With the verified organization directory cached and pinned, real built-in
    // groups open without any container key, while custom groups and role
    // mismatches are refused permanently.
    let mut h = ProtoHarness::open_migrated()?;
    let hashes = cache_org_with_groups(
        &h,
        &[
            (ADMIN_ID, &admins_payload),
            (MEMBER_ID, &members_payload),
            (GROUP_ID, &admins_payload),
            (CUSTOM_MEMBERS_ID, &members_payload),
        ],
        true,
    )?
    .hashes;
    for (group_id, expected_name) in [(ADMIN_ID, "Admins"), (MEMBER_ID, "Members")] {
        let req = name_request(group_id, &hashes[group_id], empty_proj.clone(), None);
        let opened: OpenGroupNameResponse = h.call(&rpc, &req)?;
        assert_eq!(opened.name, expected_name);
    }

    for spoofed_id in [GROUP_ID, CUSTOM_MEMBERS_ID] {
        let req = name_request(spoofed_id, &hashes[spoofed_id], empty_proj.clone(), None);
        let message = h.expect_err_message(&rpc, &req, ErrorCode::Internal)?;
        assert!(message.contains("scope does not match"), "{message}");
        assert!(message.contains("[group_name_unreadable]"), "{message}");
    }

    // Swapped built-in roles and sealed payloads on built-in groups are refused.
    let mut swapped = ProtoHarness::open_migrated()?;
    init_sync(&mut swapped)?;
    let fx = build_kek_fixture(&swapped.host)?;
    let sealed_admin =
        seal_group_name_for(&swapped, &fx, ADMIN_ID, &fx.epoch_id, &fx.kek, "Admins")?;
    for (admin_payload, member_payload, target_id) in [
        (members_payload.as_str(), members_payload.as_str(), ADMIN_ID),
        (admins_payload.as_str(), admins_payload.as_str(), MEMBER_ID),
        (sealed_admin.as_str(), members_payload.as_str(), ADMIN_ID),
    ] {
        let mut case_h = ProtoHarness::open_migrated()?;
        let case_hashes = cache_org_with_groups(
            &case_h,
            &[(ADMIN_ID, admin_payload), (MEMBER_ID, member_payload)],
            true,
        )?
        .hashes;
        let req = name_request(
            target_id,
            &case_hashes[target_id],
            Some(fx.projection.to_string()),
            Some(fx.by_user()),
        );
        let message = case_h.expect_err_message(&rpc, &req, ErrorCode::Internal)?;
        assert!(message.contains("scope does not match"), "{message}");
        assert!(message.contains("[group_name_unreadable]"), "{message}");
    }
    Ok(())
}
