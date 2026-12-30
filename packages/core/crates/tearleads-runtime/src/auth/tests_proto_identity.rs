//! `EngineIdentityService` over Protobuf, as the worker calls it before it opens a
//! database. The database of these tests has no tables, so a call that read or wrote
//! any would fail.

use tearleads_core::hash::sha256_bytes;
use tearleads_proto::Message;

use super::*;
use crate::tests_proto_dispatch::{ProtoHarness, call_proto};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn call<Req: Message, Resp: Message + Default>(
    harness: &mut ProtoHarness,
    name: &str,
    request: &Req,
) -> Result<Resp, Box<dyn std::error::Error>> {
    let method = format!("tearleads.engine.v1.EngineIdentityService/{name}");
    call_proto(&harness.host, &mut harness.state, &method, request)
}

fn create(
    harness: &mut ProtoHarness,
) -> Result<CreateIdentityResponse, Box<dyn std::error::Error>> {
    call(harness, "CreateIdentity", &CreateIdentityRequest {})
}

#[test]
fn a_created_identity_is_new_and_is_the_one_that_its_phrase_derives() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let first = create(&mut harness)?;
    let second = create(&mut harness)?;
    assert_ne!(first.seed_phrase, second.seed_phrase);
    assert_ne!(first.signing_fingerprint, second.signing_fingerprint);

    let derived: DeriveIdentityResponse = call(
        &mut harness,
        "DeriveIdentity",
        &DeriveIdentityRequest {
            seed_phrase: format!(" {} ", first.seed_phrase.to_uppercase()),
            public_only: false,
        },
    )?;
    assert_eq!(derived.status, i32::from(SeedPhraseStatus::Valid));
    assert_eq!(derived.seed_phrase, first.seed_phrase);
    assert_eq!(derived.key_pairs, first.key_pairs);
    assert_eq!(derived.signing_fingerprint, first.signing_fingerprint);
    let keys = first.key_pairs.as_ref().ok_or("no keys")?;
    assert_eq!(
        first.signing_fingerprint,
        hex_lower(&sha256_bytes(&keys.signing_public_key))
    );
    assert!(!keys.signing_secret_key.is_empty() && !keys.encapsulation_secret_key.is_empty());
    Ok(())
}

#[test]
fn a_recovery_gets_the_public_keys_and_nothing_secret() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let created = create(&mut harness)?;
    let derived: DeriveIdentityResponse = call(
        &mut harness,
        "DeriveIdentity",
        &DeriveIdentityRequest {
            seed_phrase: created.seed_phrase.clone(),
            public_only: true,
        },
    )?;
    let created_keys = created.key_pairs.as_ref().ok_or("no keys")?;
    assert_eq!(derived.seed_phrase, "");
    assert_eq!(derived.signing_fingerprint, created.signing_fingerprint);
    assert_eq!(
        derived.key_pairs,
        Some(ProtoKeyPairs {
            signing_public_key: created_keys.signing_public_key.clone(),
            signing_secret_key: Vec::new(),
            encapsulation_public_key: created_keys.encapsulation_public_key.clone(),
            encapsulation_secret_key: Vec::new(),
        })
    );
    Ok(())
}

#[test]
fn a_phrase_that_cannot_be_read_derives_nothing_and_says_why() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let cases = [
        ("abandon".to_owned(), SeedPhraseStatus::WrongWordCount),
        ("tearleads ".repeat(24), SeedPhraseStatus::UnknownWord),
        ("abandon ".repeat(24), SeedPhraseStatus::InvalidChecksum),
    ];
    for (seed_phrase, status) in cases {
        let derived: DeriveIdentityResponse = call(
            &mut harness,
            "DeriveIdentity",
            &DeriveIdentityRequest {
                seed_phrase,
                public_only: false,
            },
        )?;
        let nothing = DeriveIdentityResponse {
            status: status.into(),
            seed_phrase: String::new(),
            key_pairs: None,
            signing_fingerprint: String::new(),
        };
        assert_eq!(derived, nothing);
    }
    Ok(())
}

#[test]
fn a_check_says_which_part_of_a_saved_identity_does_not_fit() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let saved = create(&mut harness)?;
    let other = create(&mut harness)?;
    let saved_keys = saved.key_pairs.as_ref().ok_or("no keys")?;
    let other_keys = other.key_pairs.as_ref().ok_or("no keys")?;
    let with = |change: &dyn Fn(&mut ProtoKeyPairs)| {
        let mut keys = saved_keys.clone();
        change(&mut keys);
        keys
    };
    let phrase = Some(saved.seed_phrase.clone());
    let cases = [
        (saved_keys.clone(), None, IdentityCheckStatus::Valid),
        (
            saved_keys.clone(),
            phrase.clone(),
            IdentityCheckStatus::Valid,
        ),
        (
            with(&|keys| keys.signing_secret_key.clear()),
            phrase.clone(),
            IdentityCheckStatus::SigningKeyUnusable,
        ),
        (
            with(&|keys| {
                keys.signing_secret_key
                    .clone_from(&other_keys.signing_secret_key);
            }),
            phrase.clone(),
            IdentityCheckStatus::SigningKeysDiffer,
        ),
        (
            with(&|keys| {
                keys.encapsulation_secret_key
                    .clone_from(&other_keys.encapsulation_secret_key);
            }),
            phrase,
            IdentityCheckStatus::EncapsulationKeysDiffer,
        ),
        (
            saved_keys.clone(),
            Some("abandon".to_owned()),
            IdentityCheckStatus::SeedPhraseInvalid,
        ),
        (
            saved_keys.clone(),
            Some(other.seed_phrase.clone()),
            IdentityCheckStatus::SeedPhraseDiffers,
        ),
    ];
    for (keys, seed_phrase, status) in cases {
        let request = CheckIdentityRequest {
            key_pairs: Some(keys),
            seed_phrase: seed_phrase.clone(),
        };
        let checked: CheckIdentityResponse = call(&mut harness, "CheckIdentity", &request)?;
        assert_eq!(checked.status, i32::from(status), "{status:?}");
        assert_eq!(checked.signing_fingerprint, saved.signing_fingerprint);
        let kept = (status == IdentityCheckStatus::Valid)
            .then_some(seed_phrase)
            .flatten();
        assert_eq!(checked.seed_phrase, kept, "{status:?}");
    }
    Ok(())
}

#[test]
fn a_check_without_keys_is_no_valid_request() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let checked: Result<CheckIdentityResponse, _> = call(
        &mut harness,
        "CheckIdentity",
        &CheckIdentityRequest::default(),
    );
    let message = checked
        .err()
        .ok_or("a check without keys passed")?
        .to_string();
    assert!(message.contains("keyPairs"), "{message}");
    Ok(())
}

#[test]
fn open_identity_holds_root_keys_and_close_or_clear_session_wipes_them() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let created = create(&mut harness)?;
    let keys = created.key_pairs.clone().ok_or("no keys")?;
    let expected_encap_fp = hex_lower(&sha256_bytes(&keys.encapsulation_public_key));

    assert!(harness.state.open_root_identity().is_none());
    let opened: OpenIdentityResponse = call(
        &mut harness,
        "OpenIdentity",
        &OpenIdentityRequest {
            key_pairs: Some(keys.clone()),
        },
    )?;
    assert_eq!(opened.signing_fingerprint, created.signing_fingerprint);
    assert_eq!(opened.encapsulation_fingerprint, expected_encap_fp);
    let held = harness
        .state
        .open_root_identity()
        .ok_or("expected open root identity")?;
    assert_eq!(held.signing_fingerprint(), created.signing_fingerprint);
    assert_eq!(held.encapsulation_fingerprint(), expected_encap_fp);
    assert_eq!(held.keys().signing_public_key, keys.signing_public_key);
    assert_eq!(*held.keys().signing_secret_key, keys.signing_secret_key);
    assert_eq!(
        held.keys().recovery_public_key,
        keys.encapsulation_public_key
    );
    assert_eq!(
        *held.keys().recovery_secret_key,
        keys.encapsulation_secret_key
    );
    // Debug representation must redact secret keys.
    assert!(format!("{held:?}").contains("[REDACTED]"));

    let _: CloseIdentityResponse = call(&mut harness, "CloseIdentity", &CloseIdentityRequest {})?;
    assert!(harness.state.open_root_identity().is_none());

    // Re-open and verify WasmEngineState::clear (clearSession) also wipes open root keys.
    let _: OpenIdentityResponse = call(
        &mut harness,
        "OpenIdentity",
        &OpenIdentityRequest {
            key_pairs: Some(keys),
        },
    )?;
    assert!(harness.state.open_root_identity().is_some());
    harness.state.clear();
    assert!(harness.state.open_root_identity().is_none());
    Ok(())
}

#[test]
fn open_identity_rejects_missing_or_malformed_key_pairs() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let created = create(&mut harness)?;
    let valid = created.key_pairs.clone().ok_or("no keys")?;
    let mutate = |f: fn(&mut ProtoKeyPairs)| {
        let mut keys = valid.clone();
        f(&mut keys);
        OpenIdentityRequest {
            key_pairs: Some(keys),
        }
    };
    let cases = [
        OpenIdentityRequest::default(),
        mutate(|k| {
            let _ = k.signing_public_key.pop();
        }),
        mutate(|k| k.signing_secret_key.clear()),
        mutate(|k| {
            let _ = k.encapsulation_public_key.pop();
        }),
        mutate(|k| k.encapsulation_secret_key.clear()),
        mutate(|k| k.encapsulation_public_key.fill(0xff)),
    ];
    for bad in cases {
        let err: Result<OpenIdentityResponse, _> = call(&mut harness, "OpenIdentity", &bad);
        assert!(err.is_err(), "expected OpenIdentity to fail");
        assert!(harness.state.open_root_identity().is_none());
    }
    Ok(())
}

fn open_fresh_identity(
    harness: &mut ProtoHarness,
) -> Result<(tearleads_proto::v1::IdentityKeyPairs, OpenIdentityResponse), Box<dyn std::error::Error>>
{
    let created = create(harness)?;
    let keys = created.key_pairs.clone().ok_or("no keys")?;
    let opened: OpenIdentityResponse = call(
        harness,
        "OpenIdentity",
        &OpenIdentityRequest {
            key_pairs: Some(keys.clone()),
        },
    )?;
    Ok((keys, opened))
}

#[test]
fn register_and_login_reject_mismatched_open_identity_fingerprint() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let _ = open_fresh_identity(&mut harness)?;
    let open = harness.state.open_root_identity();
    for op in [
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::Register,
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::Login,
    ] {
        let mut req = tearleads_proto::engine::v1::RemoteAuthWorkflowRequest::default();
        req.operation = op.into();
        req.root_signing_key_fingerprint = Some("ff".repeat(32));
        req.use_open_root_identity = true;
        req.accepted_legal_terms_version = Some("2026-01".to_owned());
        let err = crate::auth::proto_remote_auth::decode_remote_auth_workflow_request(&req, open)
            .expect_err("mismatched fingerprint must fail closed");
        assert_eq!(err.code, ErrorCode::InvalidArgument);
    }
    Ok(())
}

#[test]
fn list_devices_and_root_actor_enforce_open_root_identity_binding() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let (keys, opened) = open_fresh_identity(&mut harness)?;
    let open = harness.state.open_root_identity();

    let mut list_device_only = tearleads_proto::engine::v1::RemoteAuthWorkflowRequest::default();
    list_device_only.operation =
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::ListDevices.into();
    list_device_only.user_id = Some("u-1".to_owned());
    list_device_only.signing_public_key = Some(keys.signing_public_key.clone());
    list_device_only.recovery_public_key = Some(keys.encapsulation_public_key.clone());
    let decoded = crate::auth::proto_remote_auth::decode_remote_auth_workflow_request(
        &list_device_only,
        open,
    )
    .map_err(|err| err.message)?;
    assert!(matches!(
        decoded,
        crate::auth::commands_remote_auth_parse::AuthWorkflowSpec::ListDevices(ref list)
            if list.unwrap_secret_key.is_none()
    ));

    let mut list_root = list_device_only.clone();
    list_root.use_open_root_identity = true;
    list_root.root_signing_key_fingerprint = Some(opened.signing_fingerprint.clone());
    let mut list_bad_pub = list_root.clone();
    list_bad_pub.signing_public_key = Some(vec![9; 4]);
    let mut remove_req = list_device_only;
    remove_req.operation =
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::RemoveDevice.into();
    remove_req.recovery_public_key = Some(vec![9; 4]);
    remove_req.target_device_id = Some("d-1".to_owned());
    let mut actor = tearleads_proto::engine::v1::RemoteDeviceActor::default();
    actor.kind = tearleads_proto::engine::v1::RemoteDeviceActorKind::Root.into();
    actor.root_signing_key_fingerprint = Some(opened.signing_fingerprint.clone());
    remove_req.actor = Some(actor);

    let mut tf_setup = tearleads_proto::engine::v1::RemoteAuthWorkflowRequest::default();
    tf_setup.operation =
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::TwoFactorSetup.into();
    tf_setup.signing_public_key = Some(keys.signing_public_key.clone());
    tf_setup.root_signing_key_fingerprint = Some(opened.signing_fingerprint.clone());
    let decoded_tf =
        crate::auth::proto_remote_auth::decode_remote_auth_workflow_request(&tf_setup, open)
            .map_err(|err| err.message)?;
    assert!(matches!(
        decoded_tf,
        crate::auth::commands_remote_auth_parse::AuthWorkflowSpec::TwoFactorSetup {
            ref root_signing_secret_key,
            ..
        } if root_signing_secret_key.as_slice() == keys.signing_secret_key.as_slice()
    ));
    let mut tf_missing_fp = tf_setup.clone();
    tf_missing_fp.root_signing_key_fingerprint = None;
    let mut tf_bad_pub = tf_setup.clone();
    tf_bad_pub.signing_public_key = Some(vec![9; 4]);
    let mut tf_enable_bad_fp = tf_setup.clone();
    tf_enable_bad_fp.operation =
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::TwoFactorEnable.into();
    tf_enable_bad_fp.root_signing_key_fingerprint = Some("ff".repeat(32));
    tf_enable_bad_fp.setup_challenge = Some("ch-1".to_owned());
    tf_enable_bad_fp.two_factor_code = Some("123456".to_owned());

    for (req, held) in [
        (list_root, None),
        (list_bad_pub, open),
        (remove_req, open),
        (tf_setup, None),
        (tf_missing_fp, open),
        (tf_bad_pub, open),
        (tf_enable_bad_fp, open),
    ] {
        let err = crate::auth::proto_remote_auth::decode_remote_auth_workflow_request(&req, held)
            .err()
            .ok_or("expected open root identity binding refusal")?;
        assert_eq!(err.code, ErrorCode::InvalidArgument);
    }
    Ok(())
}

#[test]
fn sync_credentials_and_principal_signer_enforce_open_root_identity_binding() -> TestResult {
    use tearleads_proto::engine::v1::{
        RemotePrincipalSigner, SyncAuthorCredentials, SyncCallerUnwrapKeys,
        SyncInstallCredentialsRequest,
    };

    let mut harness = ProtoHarness::open()?;
    let (keys, opened) = open_fresh_identity(&mut harness)?;
    let open = harness.state.open_root_identity();

    let mut base_req = SyncInstallCredentialsRequest::default();
    base_req.runtime_peer_seed = "peer-1".to_owned();
    base_req.author = Some(SyncAuthorCredentials {
        organization_id: "org-1".to_owned(),
        signer_user_id: "u-1".to_owned(),
        signer_device_id: Some("root-dev".to_owned()),
        use_enrolled_device_signer: false,
        signer_public_key: None,
        signer_secret_key: None,
        use_open_root_identity: true,
        root_signing_key_fingerprint: Some(opened.signing_fingerprint.clone()),
    });
    let mut caller_keys = SyncCallerUnwrapKeys::default();
    caller_keys.use_open_root_identity = true;
    caller_keys.root_signing_key_fingerprint = Some(opened.signing_fingerprint.clone());
    base_req.caller_keys = Some(caller_keys);
    let decoded =
        crate::sync::proto_sync_creds::decode_install_credentials_request(&base_req, open)
            .map_err(|err| err.message)?;
    let loaded = decoded.author.loaded()?;
    assert_eq!(loaded.signer_public_key, keys.signing_public_key);
    assert_eq!(*loaded.signer_secret_key, keys.signing_secret_key);
    assert_eq!(
        decoded
            .caller_keys
            .user_secret_keys_by_fingerprint
            .get(&opened.encapsulation_fingerprint)
            .map(|s| s.as_slice()),
        Some(keys.encapsulation_secret_key.as_slice())
    );

    let mut conflicting_flags = base_req.clone();
    conflicting_flags
        .author
        .as_mut()
        .ok_or("no author")?
        .use_enrolled_device_signer = true;
    let mut secret_with_open = base_req.clone();
    secret_with_open
        .author
        .as_mut()
        .ok_or("no author")?
        .signer_secret_key = Some(vec![7; 4]);
    let mut bad_author_pub = base_req.clone();
    bad_author_pub
        .author
        .as_mut()
        .ok_or("no author")?
        .signer_public_key = Some(vec![9; 4]);
    let mut bad_caller_fp = base_req.clone();
    bad_caller_fp
        .caller_keys
        .as_mut()
        .ok_or("no callerKeys")?
        .root_signing_key_fingerprint = Some("ff".repeat(32));

    for (req, held) in [
        (base_req, None),
        (conflicting_flags, open),
        (secret_with_open, open),
        (bad_author_pub, open),
        (bad_caller_fp, open),
    ] {
        let err = crate::sync::proto_sync_creds::decode_install_credentials_request(&req, held)
            .err()
            .ok_or("expected sync credentials open root identity refusal")?;
        assert_eq!(err.code, ErrorCode::InvalidArgument);
    }

    let valid_signer = RemotePrincipalSigner {
        user_id: "u-1".to_owned(),
        device_id: "root".to_owned(),
        signing_public_key: keys.signing_public_key.clone(),
        root_signing_key_fingerprint: opened.signing_fingerprint,
    };
    let decoded_signer = crate::org::proto_remote_org_shared::decode_principal_signer_proto(
        Some(&valid_signer),
        open,
    )
    .map_err(|err| err.message)?;
    assert_eq!(*decoded_signer.signing_secret_key, keys.signing_secret_key);

    let mut bad_signer_pub = valid_signer.clone();
    bad_signer_pub.signing_public_key = vec![9; 4];
    for (signer, held) in [(valid_signer, None), (bad_signer_pub, open)] {
        let err =
            crate::org::proto_remote_org_shared::decode_principal_signer_proto(Some(&signer), held)
                .err()
                .ok_or("expected principal signer open root identity refusal")?;
        assert_eq!(err.code, ErrorCode::InvalidArgument);
    }
    Ok(())
}
