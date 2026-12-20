//! `OpenGroupName`, with explicit and installed caller keys.

use std::collections::HashMap;

use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::admin::group_metadata::{GroupMetadataKey, encrypt_group_metadata};
use tearleads_engine::admin::policy_mutations::{
    InitialGroupPolicyInput, PrincipalSigner, build_initial_group_policy,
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

const GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";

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

/// Caches a group policy that carries `payload_ciphertext`, as verifying its
/// history does, and returns its state hash.
fn cache_group(h: &ProtoHarness, payload_ciphertext: &str) -> TestRes<String> {
    let alice = gen_keys(0x56);
    let (member, target) = alice.group_member("alice", "admin");
    alice.verify_as(&h.host, "alice");
    let policy = build_initial_group_policy(
        &mut HostRng::new(&h.host),
        &PrincipalSigner {
            user_id: "alice",
            device_id: "root",
            signing_public_key: &alice.verify_key,
            signing_secret_key: &alice.sign_key,
            checkpoints: RecipientCheckpoints::load_with_identities(&mut HostStoragePort::new(
                &h.host,
            ))?,
        },
        &InitialGroupPolicyInput {
            group_id: GROUP_ID,
            payload_ciphertext,
            initial_projection: &[member],
            initial_member_targets: &[target],
            initial_grants: &[],
            external_authority: None,
            signed_at: "2026-04-01T12:00:00.000Z",
        },
    )?;
    cache_policy(&h.host, &policy.request_json);
    Ok(policy.head.state_hash)
}

/// "Family", sealed with `key` as the container key of the epoch `epoch_id`.
fn seal_name(h: &ProtoHarness, fx: &KekFixture, epoch_id: &str, key: &[u8]) -> TestRes<String> {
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
        GROUP_ID,
        "Family",
    )?)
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

#[test]
fn a_builtin_group_name_needs_no_key() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let payload = encode_canonical_base64(br#"{"format":"group-metadata-v1","role":"members"}"#);
    let request = OpenGroupNameRequest {
        organization_id: ORG_ID.to_owned(),
        group_id: GROUP_ID.to_owned(),
        state_hash: cache_group(&h, &payload)?,
        // The page sends the container along when it reads every group's name.
        projection_json: Some("{}".to_owned()),
        caller_keys: None,
    };
    let opened: OpenGroupNameResponse = h.call(&sync_rpc("OpenGroupName"), &request)?;
    assert_eq!(opened.name, "Members");
    Ok(())
}
