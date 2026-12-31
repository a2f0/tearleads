#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{HttpPort, RngPort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use zeroize::Zeroizing;

use crate::admin::policy_mutations_ops::{InitialGroupPolicyInput, build_initial_group_policy};
use crate::admin::policy_types::{
    MemberEncryptionTarget, PrincipalProjectionEntry, PrincipalSigner,
};
use crate::admin::tests::admin_policy_history_tests::wire_state;
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, decode_enrollment_keys,
    decode_key_epoch_secrets,
};
use crate::auth::device_management::{
    DeviceMutationActor, RemoveUserDeviceInput, remove_user_device,
};
use crate::auth::tests::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::hex_lower;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::mutations::{CallerUnwrapKeys, ContainerMutationAuthor};
use crate::sync::principal_sync::ExpectedPrincipalHead;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::runner::executor_principal_signers::ReferencedGroupTarget;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress};
use crate::sync::step_self_keys::SelfKeyEpochRefreshStep;
use crate::sync::steps::policy::step_policy_warmup::{
    GroupPolicyWarmupStep, HistoricalEnvelopeState, PolicyWarmupSubPhase,
};
use crate::sync::tests::sync_container_test_helpers::make_group_policy;
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const ORIGIN: &str = "https://api.tearleads.test";
const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const GRP_ID: &str = "22222222-2222-4222-8222-222222222222";
const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW_ISO: &str = "2026-04-02T12:00:00.000Z";
const NOW_MS: u64 = 1_775_100_000_000;

fn enroll_on_chain(
    rng: &mut TestRng,
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    http: &mut StatefulDeviceChainHttp,
    root: &crate::auth::device_enrollment::RootKeyMaterial,
    label: &str,
) -> (String, Vec<Zeroizing<[u8; 32]>>, String) {
    let clock = FixedClock(NOW_MS);
    let DeviceEnrollmentOutcome::Enrolled {
        enrollment,
        chain_state_hash,
        key_epoch_secrets,
        ..
    } = http.seed_or_enroll_for_db(
        db,
        ORIGIN,
        rng,
        &clock,
        &EnrollUserDeviceInput {
            user_id: ALICE,
            root_keys: root,
            label: Some(label),
            descriptor: None,
            now_iso: NOW_ISO,
        },
    )
    else {
        panic!("expected enrolled outcome");
    };
    (enrollment.device_id, key_epoch_secrets, chain_state_hash)
}

fn make_epoch1_executor(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    root: &crate::auth::device_enrollment::RootKeyMaterial,
    epoch1_secret: &[u8; 32],
) -> DefaultSyncLaneExecutor {
    let row = get_user_device_enrollment(db, ORIGIN, ALICE)
        .unwrap()
        .unwrap();
    let keys = decode_enrollment_keys(&row).unwrap();
    let pair = derive_user_encryption_key_pair(epoch1_secret).unwrap();
    let fp = hex_lower(&sha256_bytes(&pair.public_key));
    let mut caller = CallerUnwrapKeys::default();
    let _ = caller
        .user_secret_keys_by_fingerprint
        .insert(fp, pair.secret_key);
    let mut exec = DefaultSyncLaneExecutor::new(
        ContainerMutationAuthor {
            organization_id: ORG_ID.to_owned(),
            signer_user_id: ALICE.to_owned(),
            signer_device_id: keys.device_id,
            signer_public_key: keys.signing_public_key,
            signer_secret_key: keys.signing_secret_key,
        },
        caller,
        "documents".to_owned(),
        1,
    );
    let root_fp = hex_lower(&sha256_bytes(&root.signing_public_key));
    exec.register_trusted_signer_key(
        crate::sync::document_sync_wire::WriterKeyIdentity::new(ALICE, "root", &root_fp),
        root.signing_public_key.clone(),
    )
    .unwrap();
    exec
}

pub(in crate::sync) type Ports =
    ConcreteStepPorts<tearleads_sqlite::NativeSqliteConnection, PureRustBulkCrypto, TestRng>;

pub(in crate::sync) fn deps_of<'a>(
    exec: &'a mut DefaultSyncLaneExecutor,
    storage: &'a mut tearleads_sqlite::NativeSqliteConnection,
    rng: &'a mut TestRng,
    held_citations: &'a mut HeldProjectionCitations,
) -> StepRuntimeDeps<'a, Ports> {
    StepRuntimeDeps {
        exec,
        storage,
        blob_store: None,
        crypto: &PureRustBulkCrypto,
        rng,
        held_citations,
        editing_sessions: None,
        env: StepHttpEnv {
            api_origin: ORIGIN,
            bearer_token: Some("tok"),
            now_ms: NOW_MS,
            now_iso: NOW_ISO,
        },
    }
}

/// The group is verified, and only its old key needs a newer key of the user's.
/// Then the server forges a link of the user's own device chain.
#[test]
fn a_forged_link_of_the_own_chain_is_no_incident_of_the_group() {
    let mut rng = TestRng(52);
    let root = gen_root_keys(&mut rng);
    let mut chain = StatefulDeviceChainHttp::new();
    let (dir1, dir2) = (
        TempTestDir::new("own-chain-1"),
        TempTestDir::new("own-chain-2"),
    );
    let mut db = open_chacha_db(&dir1, "d1.db", 0x11);
    let mut other_db = open_chacha_db(&dir2, "d2.db", 0x22);
    let (_, secrets, _) = enroll_on_chain(&mut rng, &mut db, &mut chain, &root, "dev1");
    let _ = enroll_on_chain(&mut rng, &mut other_db, &mut chain, &root, "dev2");
    chain.links[1]["state"]["signature"] = chain.links[0]["state"]["signature"].clone();

    let (group, ..) = make_group_policy(&mut rng, GRP_ID, &[ALICE]);
    let mut exec = make_epoch1_executor(&mut db, &root, &secrets[0]);
    let (mut held, mut warmed) = (HeldProjectionCitations::default(), StringSet::new());
    let mut deps = deps_of(&mut exec, &mut db, &mut rng, &mut held);
    let mut step = GroupPolicyWarmupStep::for_targets(&deps, Vec::new());
    step.checking = Some((ORG_ID.to_owned(), GRP_ID.to_owned()));
    step.sub = PolicyWarmupSubPhase::RefreshSelfKeysHistorical {
        state: HistoricalEnvelopeState {
            target: ReferencedGroupTarget {
                organization_id: ORG_ID.to_owned(),
                head: ExpectedPrincipalHead {
                    principal_type: "group".to_owned(),
                    principal_id: GRP_ID.to_owned(),
                    version: group.version,
                    key_epoch: group.key_epoch,
                    key_fingerprint: group.key_fingerprint.clone(),
                    state_hash: group.state_hash.clone(),
                },
            },
            ver_i64: 1,
            head_state_hash: group.state_hash.clone(),
            policy_ref: group,
            epoch_id: String::new(),
            enc_pk_b64: String::new(),
        },
        envelopes: Vec::new(),
        refresh: Box::new(SelfKeyEpochRefreshStep::new()),
    };
    let mut incoming = None;
    let refused = loop {
        match step.step(&mut deps, incoming.take(), &mut warmed) {
            Ok(SyncStepProgress::NeedHttp(request)) => incoming = Some(chain.send(&request)),
            Ok(SyncStepProgress::Done(_)) => panic!("the chain was accepted"),
            Err(err) => break err,
        }
    };
    assert!(matches!(refused, SyncError::Keying(_)), "{refused:?}");
    step.record_refusal(&mut deps, &refused);
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    let reported = incidents.into_iter().map(|it| it.object_kind);
    assert_eq!(Vec::from_iter(reported), [""; 0]);
}

#[allow(clippy::too_many_lines)]
#[test]
fn surviving_device_refreshes_epoch2_mid_session_while_removed_device_stays_isolated() {
    let mut rng = TestRng(51);
    let root = gen_root_keys(&mut rng);
    let mut chain_http = StatefulDeviceChainHttp::new();

    let dir1 = TempTestDir::new("self-keys-dev1");
    let mut db1 = open_chacha_db(&dir1, "d1.db", 0x11);
    let dir2 = TempTestDir::new("self-keys-dev2");
    let mut db2 = open_chacha_db(&dir2, "d2.db", 0x22);
    let dir3 = TempTestDir::new("self-keys-dev3");
    let mut db3 = open_chacha_db(&dir3, "d3.db", 0x33);

    // Enroll Device 1, Device 2, Device 3 all at epoch 1.
    let (_dev1_id, ep1_secrets, _) =
        enroll_on_chain(&mut rng, &mut db1, &mut chain_http, &root, "dev1");
    let (dev2_id, _, _) = enroll_on_chain(&mut rng, &mut db2, &mut chain_http, &root, "dev2");
    let (_dev3_id, _, _) = enroll_on_chain(&mut rng, &mut db3, &mut chain_http, &root, "dev3");

    // Device 1 removes Device 2 -> rotates user key epoch to 2 (wrapped for Device 1 & Device 3, NOT Device 2).
    let clock = FixedClock(NOW_MS);
    let removal = {
        let mut client = SyncHttpClient::new(ORIGIN, &mut chain_http, &clock).unwrap();
        client
            .set_session(SessionContext {
                user_id: ALICE.to_owned(),
                token: "tok".to_owned(),
                issued_at_ms: clock.0,
                login_ws_ticket: None,
            })
            .unwrap();
        let row1 = get_user_device_enrollment(&mut db1, ORIGIN, ALICE)
            .unwrap()
            .unwrap();
        let k1 = decode_enrollment_keys(&row1).unwrap();
        remove_user_device(
            &mut db1,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &RemoveUserDeviceInput {
                user_id: ALICE,
                root_signing_public_key: &root.signing_public_key,
                root_recovery_public_key: &root.recovery_public_key,
                actor: DeviceMutationActor::device(&k1, None),
                target_device_id: &dev2_id,
                now_iso: NOW_ISO,
            },
        )
        .unwrap()
    };
    assert_eq!(removal.key_epoch, 2);

    // Build an Admins group policy wrapped exclusively to Alice's epoch-2 user encryption key.
    let ep2_pair = derive_user_encryption_key_pair(&removal.key_epoch_secrets[1]).unwrap();
    let ep2_fp = hex_lower(&sha256_bytes(&ep2_pair.public_key));
    let alice_bundle_fp = user_identity_bundle_fingerprint(
        ORIGIN,
        ALICE,
        &root.signing_public_key,
        &root.recovery_public_key,
    );
    let grp = build_initial_group_policy(
        &mut rng,
        &PrincipalSigner {
            user_id: ALICE,
            device_id: "root",
            signing_public_key: &root.signing_public_key,
            signing_secret_key: &root.signing_secret_key,
            checkpoints: RecipientCheckpoints::none(),
        },
        &InitialGroupPolicyInput {
            group_id: GRP_ID,
            payload_ciphertext: "admins-ct",
            initial_projection: &[PrincipalProjectionEntry {
                user_id: ALICE.to_owned(),
                role: "admin".to_owned(),
                identity_bundle_fingerprint: alice_bundle_fp,
            }],
            initial_member_targets: &[MemberEncryptionTarget {
                user_id: ALICE.to_owned(),
                user_device_state_hash: removal.state_hash.clone(),
                user_key_epoch: 2,
                public_key: ep2_pair.public_key,
            }],
            initial_grants: &[],
            external_authority: None,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    let group_bundle = json!({
        "principalType": "group",
        "principalId": GRP_ID,
        "currentState": wire_state(&grp),
        "currentProjection": grp.request_json["projection"],
        "currentGrants": grp.request_json["grants"],
        "currentPayload": grp.request_json["encryptedPayload"],
        "currentMemberEnvelopes": {
            "principalType": "group",
            "principalId": GRP_ID,
            "epoch": grp.head.key_epoch,
            "stateHash": grp.head.state_hash,
            "envelopes": grp.request_json["memberEnvelopes"],
        },
        "previousStates": [],
    });
    let fake_projection = json!({
        "path": [{
            "state": {
                "organizationId": ORG_ID,
                "containerId": "44444444-4444-4444-8444-444444444444",
                "referencedPrincipalHeads": [grp.head.to_json()],
            }
        }]
    });

    // 1) Surviving Device 3 (still at epoch 1 in memory & SQLite) warms the epoch-2 group policy.
    let mut exec3 = make_epoch1_executor(&mut db3, &root, &ep1_secrets[0]);
    assert!(
        !exec3
            .caller_keys()
            .user_secret_keys_by_fingerprint
            .contains_key(&ep2_fp)
    );
    let mut held3 = HeldProjectionCitations::default();
    let mut warmed3 = StringSet::new();
    let mut step3 = {
        let deps = deps_of(&mut exec3, &mut db3, &mut rng, &mut held3);
        GroupPolicyWarmupStep::for_projection(&deps, &fake_projection)
    };
    let mut incoming = None;
    let staged3 = loop {
        let mut deps = deps_of(&mut exec3, &mut db3, &mut rng, &mut held3);
        match step3
            .step(&mut deps, incoming.take(), &mut warmed3)
            .unwrap()
        {
            SyncStepProgress::Done(staged) => break staged,
            SyncStepProgress::NeedHttp(req) => {
                let resp = if req
                    .url
                    .ends_with(&format!("/principals/group/{GRP_ID}/policy"))
                {
                    Ok(json_resp(200, &group_bundle))
                } else {
                    chain_http.send(&req)
                };
                incoming = Some(resp);
            }
        }
    };
    assert!(
        exec3
            .caller_keys()
            .user_secret_keys_by_fingerprint
            .contains_key(&ep2_fp)
    );
    assert!(!staged3.group_secret_keys_by_epoch_id.is_empty());
    let row3_after = get_user_device_enrollment(&mut db3, ORIGIN, ALICE)
        .unwrap()
        .unwrap();
    assert_eq!(
        decode_key_epoch_secrets(&row3_after.key_epoch_secrets)
            .unwrap()
            .len(),
        2
    );

    // 2) Removed Device 2 runs SelfKeyEpochRefreshStep -> learns it was removed, gets NO epoch-2 key!
    let mut exec2 = make_epoch1_executor(&mut db2, &root, &ep1_secrets[0]);
    let mut held2 = HeldProjectionCitations::default();
    let mut refresh2 = SelfKeyEpochRefreshStep::new();
    let mut inc2 = None;
    let mut saw_keys_req = false;
    let added2 = loop {
        let mut deps = deps_of(&mut exec2, &mut db2, &mut rng, &mut held2);
        match refresh2.step(&mut deps, inc2.take()).unwrap() {
            SyncStepProgress::Done(added) => break added,
            SyncStepProgress::NeedHttp(req) => {
                if req.url.ends_with("/auth/device-state/keys") {
                    saw_keys_req = true;
                }
                inc2 = Some(chain_http.send(&req));
            }
        }
    };
    assert!(!added2);
    assert!(!saw_keys_req);
    assert!(
        !exec2
            .caller_keys()
            .user_secret_keys_by_fingerprint
            .contains_key(&ep2_fp)
    );
    let row2_after = get_user_device_enrollment(&mut db2, ORIGIN, ALICE)
        .unwrap()
        .unwrap();
    assert_eq!(row2_after.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(
        decode_key_epoch_secrets(&row2_after.key_epoch_secrets)
            .unwrap()
            .len(),
        0
    );
    let _ = &mut rng.fill_bytes(&mut [0_u8; 1]);
}
