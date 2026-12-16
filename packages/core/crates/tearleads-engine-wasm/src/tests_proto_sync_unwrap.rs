//! Positive round-trip and validation tests for `SyncInstallCredentials`
//! (caller keys, group policies, enrolled-device author), `UnwrapContainerKeks`
//! (explicit and installed caller keys), and `ClearRemoteSyncState` replacement.

use std::collections::HashMap;

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_client::sync::purge_ids::{PurgeReplacementDomain, derive_purge_replacement_id};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use tearleads_engine::sync::crypto_kek_wrap::{
    derive_principal_recipient_key_epoch_id, derive_user_recipient_key_epoch_id,
    wrap_container_kek_for_recipient,
};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    BootstrapLocalRootContainerRequest, BootstrapLocalRootContainerResponse,
    ClearRemoteSyncStateRequest, ClearRemoteSyncStateResponse, GetContainerRequest,
    GetContainerResponse, RemoteSyncStateReplacement, SaveDocumentRequest, SaveDocumentResponse,
    SyncAuthorCredentials, SyncCallerUnwrapKeys, SyncGroupPrincipalPolicy, SyncHistoricalGroupHead,
    SyncInitRequest, SyncInitResponse, SyncInstallCredentialsRequest,
    SyncInstallCredentialsResponse, SyncSetSessionRequest, SyncSetSessionResponse,
    SyncTrustedSignerPublicKey, SyncUserEncryptionTarget, UnwrapContainerKeksRequest,
    UnwrapContainerKeksResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::tests_proto_containers::TestRes;
use crate::tests_proto_dispatch::ProtoHarness;

fn sync_rpc(name: &str) -> String {
    format!("tearleads.engine.v1.EngineSyncService/{name}")
}

const ENROLLED_DEV_ID: &str = "44444444-4444-4444-8444-444444444444";

fn init_sync(h: &mut ProtoHarness) -> TestRes<()> {
    let _: SyncInitResponse = h.call(
        &sync_rpc("SyncInit"),
        &SyncInitRequest {
            api_origin: "https://api.example".to_owned(),
            app_kind: Some("documents".to_owned()),
            user_id: "alice".to_owned(),
            device_id: ENROLLED_DEV_ID.to_owned(),
        },
    )?;
    let _: SyncSetSessionResponse = h.call(
        &sync_rpc("SyncSetSession"),
        &SyncSetSessionRequest {
            user_id: "alice".to_owned(),
            token: "tok-1".to_owned(),
            issued_at_ms: 1_775_044_800_000,
            login_ws_ticket: None,
        },
    )?;
    Ok(())
}

struct KekFixture {
    epoch_id: String,
    kek: [u8; 32],
    user_fp: String,
    user_pk: Vec<u8>,
    user_sk: Vec<u8>,
    group_epoch_id: String,
    group_fp: String,
    group_pk: Vec<u8>,
    group_sk: Vec<u8>,
    projection: Value,
}

fn build_kek_fixture(h: &ProtoHarness) -> TestRes<KekFixture> {
    let container_id = "ctr-unwrap-1";
    let kek = [0x4Au8; 32];
    let epoch_id = compute_container_kek_material_id(container_id, 1, &kek)?;
    let container_pair = derive_container_kek_wrapping_key_pair(container_id, &kek)?;
    let (user_pub, user_secret) = ml_kem1024_keygen(&[0x51; 64])?;
    let (group_pub, group_secret) = ml_kem1024_keygen(&[0x52; 64])?;
    let user_fp = hex_lower(&sha256_bytes(&user_pub));
    let group_fp = hex_lower(&sha256_bytes(&group_pub));
    let user_epoch_id = derive_user_recipient_key_epoch_id("alice", 1, &"a".repeat(64));
    let group_epoch_id =
        derive_principal_recipient_key_epoch_id("group", "grp-1", 1, &"b".repeat(64));
    let mut rng = HostRng::new(&h.host);
    let user_wrap = wrap_container_kek_for_recipient(&mut rng, &user_pub, &kek)?;
    let group_wrap = wrap_container_kek_for_recipient(&mut rng, &group_pub, &kek)?;
    let projection = json!({
        "path": [{
            "state": {
                "containerId": container_id,
                "containerKeyEpochId": epoch_id,
                "containerKeyPublicKey": encode_canonical_base64(&container_pair.public_key),
            }
        }],
        "containerKeks": [{
            "containerId": container_id,
            "containerKeyEpoch": 1,
            "containerKeyEpochId": epoch_id,
            "wraps": [
                {
                    "containerKeyEpochId": epoch_id,
                    "recipientKind": "user",
                    "recipientId": "alice",
                    "recipientKeyEpochId": user_epoch_id,
                    "recipientKeyFingerprint": user_fp,
                    "kemCipherText": user_wrap.kem_ciphertext_b64,
                    "wrappedKey": user_wrap.wrapped_key_b64,
                    "wrapManifestHash": "c".repeat(64),
                },
                {
                    "containerKeyEpochId": epoch_id,
                    "recipientKind": "group",
                    "recipientId": "grp-1",
                    "recipientKeyEpochId": group_epoch_id,
                    "recipientKeyFingerprint": group_fp,
                    "kemCipherText": group_wrap.kem_ciphertext_b64,
                    "wrappedKey": group_wrap.wrapped_key_b64,
                    "wrapManifestHash": "c".repeat(64),
                },
            ],
        }],
    });
    Ok(KekFixture {
        epoch_id,
        kek,
        user_fp,
        user_pk: user_pub,
        user_sk: user_secret,
        group_epoch_id,
        group_fp,
        group_pk: group_pub,
        group_sk: group_secret,
        projection,
    })
}

fn full_credentials_request(
    fx: &KekFixture,
    author: SyncAuthorCredentials,
    member_user_ids: Vec<String>,
    hist_members: Vec<String>,
    signer_pk: Vec<u8>,
) -> SyncInstallCredentialsRequest {
    let mut req = SyncInstallCredentialsRequest::default();
    req.author = Some(author);
    req.caller_keys = Some(SyncCallerUnwrapKeys {
        user_secret_keys_by_fingerprint: HashMap::from([(fx.user_fp.clone(), fx.user_sk.clone())]),
        group_secret_keys_by_epoch_id: HashMap::from([(
            fx.group_epoch_id.clone(),
            fx.group_sk.clone(),
        )]),
    });
    req.user_targets = vec![SyncUserEncryptionTarget {
        user_id: "alice".to_owned(),
        user_device_state_hash: "a".repeat(64),
        user_key_epoch: 1,
        public_key: fx.user_pk.clone(),
        key_fingerprint: fx.user_fp.clone(),
    }];
    req.group_policies = vec![SyncGroupPrincipalPolicy {
        principal_id: "grp-1".to_owned(),
        version: 2,
        key_epoch: 1,
        state_hash: "b".repeat(64),
        key_fingerprint: fx.group_fp.clone(),
        encapsulation_public_key: fx.group_pk.clone(),
        member_user_ids,
        historical_heads: vec![SyncHistoricalGroupHead {
            version: 1,
            key_epoch: 1,
            state_hash: "d".repeat(64),
            key_fingerprint: fx.group_fp.clone(),
            member_user_ids: hist_members,
        }],
    }];
    req.signer_public_keys = vec![SyncTrustedSignerPublicKey {
        user_id: "alice".to_owned(),
        device_id: "dev-a".to_owned(),
        key_fingerprint: hex_lower(&sha256_bytes(&signer_pk)),
        public_key: signer_pk,
    }];
    req.known_keks = HashMap::from([("epoch-known".to_owned(), vec![0x11; 32])]);
    req.runtime_peer_seed = "seed-full".to_owned();
    req
}

#[test]
fn sync_install_credentials_exercises_caller_keys_group_policies_enrolled_signer_and_rejections()
-> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    init_sync(&mut h)?;
    let fx = build_kek_fixture(&h)?;
    let (sign_pub, sign_secret) = ml_dsa87_keygen(&[0x53; 32])?;

    let explicit_author = SyncAuthorCredentials {
        organization_id: "org-1".to_owned(),
        signer_user_id: "alice".to_owned(),
        signer_device_id: Some(ENROLLED_DEV_ID.to_owned()),
        use_enrolled_device_signer: false,
        signer_public_key: Some(sign_pub.clone()),
        signer_secret_key: Some(sign_secret.clone()),
    };

    // Empty member_user_ids must be rejected in both top-level policy and historical_heads.
    let bad_policy = full_credentials_request(
        &fx,
        explicit_author.clone(),
        vec![String::new()],
        vec!["alice".to_owned()],
        sign_pub.clone(),
    );
    h.expect_err(
        &sync_rpc("SyncInstallCredentials"),
        &bad_policy,
        ErrorCode::InvalidArgument,
    )?;
    let bad_hist = full_credentials_request(
        &fx,
        explicit_author.clone(),
        vec!["alice".to_owned()],
        vec![String::new()],
        sign_pub.clone(),
    );
    h.expect_err(
        &sync_rpc("SyncInstallCredentials"),
        &bad_hist,
        ErrorCode::InvalidArgument,
    )?;

    // Full explicit credentials with non-empty callerKeys, userTargets, groupPolicies, signerPublicKeys.
    let good_req = full_credentials_request(
        &fx,
        explicit_author,
        vec!["alice".to_owned()],
        vec!["alice".to_owned()],
        sign_pub.clone(),
    );
    let ok_res: SyncInstallCredentialsResponse =
        h.call(&sync_rpc("SyncInstallCredentials"), &good_req)?;
    assert!(
        ok_res
            .status
            .as_ref()
            .is_some_and(|s| s.credentials_installed)
    );

    // Enrolled-device author fails when no enrolled device exists, then succeeds once enrolled.
    let enrolled_author = SyncAuthorCredentials {
        organization_id: "org-1".to_owned(),
        signer_user_id: "alice".to_owned(),
        signer_device_id: None,
        use_enrolled_device_signer: true,
        signer_public_key: None,
        signer_secret_key: None,
    };
    let enrolled_req = full_credentials_request(
        &fx,
        enrolled_author,
        vec!["alice".to_owned()],
        vec!["alice".to_owned()],
        sign_pub.clone(),
    );
    h.expect_err(
        &sync_rpc("SyncInstallCredentials"),
        &enrolled_req,
        ErrorCode::Internal,
    )?;

    let (enc_pub, enc_secret) = ml_kem1024_keygen(&[0x54; 64])?;
    let row = UserDeviceEnrollment {
        identity_trust_domain: "https://api.example".to_owned(),
        user_id: "alice".to_owned(),
        status: DeviceEnrollmentStatus::Enrolled,
        device_id: ENROLLED_DEV_ID.to_owned(),
        signing_public_key: encode_canonical_base64(&sign_pub),
        signing_private_key: encode_canonical_base64(&sign_secret),
        encapsulation_public_key: encode_canonical_base64(&enc_pub),
        encapsulation_secret_key: encode_canonical_base64(&enc_secret),
        key_epoch_secrets: "[]".to_owned(),
        chain_version: 1,
        chain_state_hash: "e".repeat(64),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
    };
    save_user_device_enrollment(&mut HostStoragePort::new(&h.host), &row, false)?;

    let enrolled_ok: SyncInstallCredentialsResponse =
        h.call(&sync_rpc("SyncInstallCredentials"), &enrolled_req)?;
    assert!(
        enrolled_ok
            .status
            .as_ref()
            .is_some_and(|s| s.credentials_installed)
    );
    Ok(())
}

#[test]
fn unwrap_container_keks_round_trip_with_explicit_and_installed_caller_keys() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    init_sync(&mut h)?;
    let fx = build_kek_fixture(&h)?;
    let proj_json = fx.projection.to_string();

    // 1. Explicit user caller key unwraps the 32-byte KEK.
    let by_user: UnwrapContainerKeksResponse = h.call(
        &sync_rpc("UnwrapContainerKeks"),
        &UnwrapContainerKeksRequest {
            projection_json: proj_json.clone(),
            caller_keys: Some(SyncCallerUnwrapKeys {
                user_secret_keys_by_fingerprint: HashMap::from([(
                    fx.user_fp.clone(),
                    fx.user_sk.clone(),
                )]),
                group_secret_keys_by_epoch_id: HashMap::new(),
            }),
        },
    )?;
    assert_eq!(
        by_user.keys_by_epoch_id.get(&fx.epoch_id),
        Some(&fx.kek.to_vec())
    );

    // 2. Explicit group caller key also unwraps the 32-byte KEK.
    let by_group: UnwrapContainerKeksResponse = h.call(
        &sync_rpc("UnwrapContainerKeks"),
        &UnwrapContainerKeksRequest {
            projection_json: proj_json.clone(),
            caller_keys: Some(SyncCallerUnwrapKeys {
                user_secret_keys_by_fingerprint: HashMap::new(),
                group_secret_keys_by_epoch_id: HashMap::from([(
                    fx.group_epoch_id.clone(),
                    fx.group_sk.clone(),
                )]),
            }),
        },
    )?;
    assert_eq!(
        by_group.keys_by_epoch_id.get(&fx.epoch_id),
        Some(&fx.kek.to_vec())
    );

    // 3. Omitting caller_keys falls back to keys installed via SyncInstallCredentials.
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
    let by_fallback: UnwrapContainerKeksResponse = h.call(
        &sync_rpc("UnwrapContainerKeks"),
        &UnwrapContainerKeksRequest {
            projection_json: proj_json,
            caller_keys: None,
        },
    )?;
    assert_eq!(
        by_fallback.keys_by_epoch_id.get(&fx.epoch_id),
        Some(&fx.kek.to_vec())
    );
    Ok(())
}

#[test]
fn clear_remote_sync_state_replacement_creates_replacement_root_and_resets_org() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let old_org = "11111111-1111-4111-8111-111111111111";
    let new_org = "22222222-2222-4222-8222-222222222222";
    let old_root = "33333333-3333-4333-8333-333333333333";
    let new_root = "55555555-5555-4555-8555-555555555555";
    let user_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let mut boot = BootstrapLocalRootContainerRequest::default();
    boot.container_id = Some(old_root.to_owned());
    boot.organization_id = Some(old_org.to_owned());
    let _: BootstrapLocalRootContainerResponse = h.call(
        "tearleads.engine.v1.EngineContainerService/BootstrapLocalRootContainer",
        &boot,
    )?;
    let mut save = SaveDocumentRequest::default();
    save.local_id = "doc-old".to_owned();
    save.document_kind = Some("note".to_owned());
    save.container_id = Some(old_root.to_owned());
    save.organization_id = Some(old_org.to_owned());
    save.runtime_peer_seed = "seed-old".to_owned();
    save.text = Some("Old org note".to_owned());
    let _: SaveDocumentResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save,
    )?;

    let req = ClearRemoteSyncStateRequest {
        organization_id: old_org.to_owned(),
        now_iso: Some("2026-12-16T00:00:00.000Z".to_owned()),
        replacement: Some(RemoteSyncStateReplacement {
            organization_id: new_org.to_owned(),
            root_container_id: new_root.to_owned(),
            user_id: user_id.to_owned(),
            identity_trust_domain: Some("https://api.example".to_owned()),
        }),
    };
    // Without an enrolled device encryption key epoch secret, replacement fails closed.
    h.expect_err(
        &sync_rpc("ClearRemoteSyncState"),
        &req,
        ErrorCode::InvalidArgument,
    )?;

    let epoch_secret = [0x77_u8; 32];
    let enrollment = UserDeviceEnrollment {
        identity_trust_domain: "https://api.example".to_owned(),
        user_id: user_id.to_owned(),
        status: DeviceEnrollmentStatus::Enrolled,
        device_id: "dev-reset".to_owned(),
        signing_public_key: encode_canonical_base64(&[1_u8; 32]),
        signing_private_key: encode_canonical_base64(&[2_u8; 32]),
        encapsulation_public_key: encode_canonical_base64(&[3_u8; 32]),
        encapsulation_secret_key: encode_canonical_base64(&[4_u8; 32]),
        key_epoch_secrets: json!([encode_canonical_base64(&epoch_secret)]).to_string(),
        chain_version: 1,
        chain_state_hash: "a".repeat(64),
        updated_at: "2026-12-16T00:00:00.000Z".to_owned(),
    };
    save_user_device_enrollment(&mut HostStoragePort::new(&h.host), &enrollment, false)?;

    let res: ClearRemoteSyncStateResponse = h.call(&sync_rpc("ClearRemoteSyncState"), &req)?;
    assert_eq!(res.reset_container_count, 1);
    assert_eq!(res.reset_document_count, 2);
    assert_eq!(res.queued_container_create_count, 1);
    assert_eq!(res.queued_document_update_count, 2);

    let derived = derive_purge_replacement_id(
        PurgeReplacementDomain::Container,
        new_org,
        old_root,
        &epoch_secret,
    )?;
    let remapped: GetContainerResponse = h.call(
        "tearleads.engine.v1.EngineContainerService/GetContainer",
        &GetContainerRequest { id: derived },
    )?;
    let ctr = remapped
        .container
        .ok_or("expected remapped replacement container")?;
    assert_eq!(ctr.organization_id, new_org);
    assert_eq!(ctr.parent_id.as_deref(), Some(new_root));
    Ok(())
}
