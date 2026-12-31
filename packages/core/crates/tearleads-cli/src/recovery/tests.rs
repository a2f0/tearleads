#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::derive_identity_key_pairs;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::envelopes::{
    normalize_user_key_envelopes, user_key_envelopes_hash,
};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::limits::USER_DEVICE_STATE_SUITE;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign, ml_kem1024_keygen};
use tearleads_engine::admin::policy_types::MemberEncryptionTarget;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::roster::RegisteredSeedMember;
use tearleads_engine::sync::crypto::{
    compute_user_encryption_key_fingerprint, derive_user_encryption_key_pair,
};
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_engine::sync::recipient_checkpoints::Recipient;
use tearleads_engine::sync::{SyncError, artifact_from_json, hex_lower};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use super::{
    MAX_STALE_SEED_RETRIES, SessionRefreshContext, UserRefreshGate, classify_seed_stale_error,
    refresh_session_chains_and_policies, resolve_delegated_user_grant_recipient,
    retry_on_stale_seed_state,
};
use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_mock_crypto::{DEVICE_ID, NOW, ORG_PERSONAL, USER_ID};

const ORIGIN: &str = "http://127.0.0.1:3001";

fn conflict(code: Option<&str>, body: Value) -> CliError {
    CliError::Seed(SeedError::Sync(SyncError::http_status(
        409,
        code.map(str::to_owned),
        "conflict".to_owned(),
        None,
        Some(body),
    )))
}

#[test]
fn classify_seed_stale_error_handles_409_codes_recipients_and_missing_signers() {
    let epoch_stale = conflict(
        Some("user_key_epoch_stale"),
        json!({ "code": "user_key_epoch_stale", "userIds": ["u-1", "u-2", "u-1"] }),
    );
    let rec = classify_seed_stale_error(&epoch_stale).unwrap();
    assert_eq!(rec.user_ids, vec!["u-1".to_owned(), "u-2".to_owned()]);
    assert_eq!(rec.user_gate, UserRefreshGate::KnownUserOnly);
    assert!(rec.refresh_policies);

    let policy_stale = conflict(
        Some("principal_policy_stale"),
        json!({ "code": "principal_policy_stale" }),
    );
    let rec = classify_seed_stale_error(&policy_stale).unwrap();
    assert!(rec.refresh_own_chain && rec.refresh_policies);

    let ctr_stale = conflict(
        Some("container_mutation_state_stale"),
        json!({ "code": "container_mutation_state_stale" }),
    );
    let rec = classify_seed_stale_error(&ctr_stale).unwrap();
    assert!(!rec.refresh_policies);

    let group_behind = CliError::Sync(SyncError::RecipientBehind(Recipient::Group(
        "grp-1".to_owned(),
    )));
    let rec = classify_seed_stale_error(&group_behind).unwrap();
    assert!(rec.refresh_policies);

    let kek_repair = CliError::Seed(SeedError::Sync(SyncError::ContainerKekRepairRequired {
        container_id: "ctr-1".to_owned(),
    }));
    let rec = classify_seed_stale_error(&kek_repair).unwrap();
    assert!(rec.refresh_own_chain && rec.refresh_policies);

    let untrusted = CliError::Sync(SyncError::Crypto(
        "untrusted or unknown signer key for user user-owner device device:dev-2:hh".to_owned(),
    ));
    let rec = classify_seed_stale_error(&untrusted).unwrap();
    assert_eq!(rec.user_ids, vec!["user-owner".to_owned()]);
    assert_eq!(rec.user_gate, UserRefreshGate::KnownUserMustAdvance);

    let missing_signer = CliError::Sync(SyncError::Crypto(
        "missing trusted ML-DSA-87 public key for signer user-owner/device:dev-2:hh/fp".to_owned(),
    ));
    let rec = classify_seed_stale_error(&missing_signer).unwrap();
    assert_eq!(rec.user_ids, vec!["user-owner".to_owned()]);
    assert_eq!(rec.user_gate, UserRefreshGate::KnownUserMustAdvance);

    // Non-stale 409 (e.g. structural depth cap or generic conflict) is NOT retried.
    let non_stale = conflict(Some("container_path_too_deep"), json!({}));
    assert!(classify_seed_stale_error(&non_stale).is_none());
}

#[test]
fn retry_on_stale_seed_state_stops_immediately_when_refresh_reports_no_progress() {
    let stale = || {
        conflict(
            Some("user_key_epoch_stale"),
            json!({ "userIds": ["stranger-uid"] }),
        )
    };
    let mut attempts = 0_usize;
    let res = retry_on_stale_seed_state(
        &mut attempts,
        |n| {
            *n += 1;
            Err::<(), _>(stale())
        },
        |_, _, _| Ok(false),
    );
    assert!(res.is_err());
    assert_eq!(attempts, 1, "no-progress refresh must stop immediately");

    let mut capped_attempts = 0_usize;
    let capped = retry_on_stale_seed_state(
        &mut capped_attempts,
        |n| {
            *n += 1;
            Err::<(), _>(stale())
        },
        |_, _, _| Ok(true),
    );
    assert!(capped.is_err());
    assert_eq!(capped_attempts, MAX_STALE_SEED_RETRIES + 1);

    // A concurrent stale error thrown DURING `on_stale` consumes from the same
    // retry budget instead of aborting the seed prematurely.
    let mut step_runs = 0_usize;
    let mut refresh_runs = 0_usize;
    let recovered = retry_on_stale_seed_state(
        &mut (0_usize, 0_usize),
        |(s, _)| {
            *s += 1;
            step_runs = *s;
            if *s == 1 { Err(stale()) } else { Ok("done") }
        },
        |(_, r), _, _| {
            *r += 1;
            refresh_runs = *r;
            if *r == 1 {
                Err(conflict(Some("container_mutation_state_stale"), json!({})))
            } else {
                Ok(true)
            }
        },
    )
    .unwrap();
    assert_eq!(recovered, "done");
    assert_eq!((step_runs, refresh_runs), (2, 2));

    // Repeated stale errors inside `on_stale` stop at MAX_STALE_SEED_RETRIES.
    let mut refresh_only = 0_usize;
    let exhausted = retry_on_stale_seed_state(
        &mut refresh_only,
        |_| Err::<(), _>(stale()),
        |r, _, _| {
            *r += 1;
            Err(conflict(Some("principal_policy_stale"), json!({})))
        },
    );
    assert!(exhausted.is_err());
    assert_eq!(refresh_only, MAX_STALE_SEED_RETRIES);
}

fn make_target(hash_ch: &str, epoch: u64, key_byte: u8) -> MemberEncryptionTarget {
    MemberEncryptionTarget {
        user_id: "u-sam".to_owned(),
        user_device_state_hash: hash_ch.repeat(64),
        user_key_epoch: epoch,
        public_key: vec![key_byte; 64],
    }
}

#[test]
fn resolve_delegated_user_grant_recipient_accepts_device_advance_and_rejects_downgrade_or_forgery()
{
    let member = RegisteredSeedMember {
        created: false,
        user_key_epoch: 2,
        user_device_state_hash: "a".repeat(64),
        user_encryption_public_key: vec![3; 64],
        signing_public_key: vec![1; 32],
        encapsulation_public_key: vec![2; 32],
        device_id: "dev-1".to_owned(),
        organization_id: "org-sam".to_owned(),
        user_id: "u-sam".to_owned(),
    };

    // Case 1: member paired a second device (state hash advanced, same epoch & key) -> accepted.
    let mut targets = StringMap::from([("u-sam".to_owned(), make_target("b", 2, 3))]);
    let advanced = resolve_delegated_user_grant_recipient("sam", &member, &targets).unwrap();
    assert_eq!(advanced.user_device_state_hash, "b".repeat(64));
    assert_eq!(advanced.user_key_epoch, 2);

    // Case 2: member rotated to a strictly newer key epoch under pinned root -> accepted.
    let _ = targets.insert("u-sam".to_owned(), make_target("c", 3, 9));
    let rotated = resolve_delegated_user_grant_recipient("sam", &member, &targets).unwrap();
    assert_eq!(rotated.user_key_epoch, 3);
    assert_eq!(rotated.public_key, vec![9; 64]);

    // Case 3: same epoch with substituted public key -> rejected.
    let _ = targets.insert("u-sam".to_owned(), make_target("b", 2, 7));
    assert!(resolve_delegated_user_grant_recipient("sam", &member, &targets).is_err());

    // Case 4: epoch downgrade (epoch 1 < expected 2) -> rejected.
    let _ = targets.insert("u-sam".to_owned(), make_target("0", 1, 3));
    assert!(resolve_delegated_user_grant_recipient("sam", &member, &targets).is_err());
}

pub(super) struct FixedClock;
impl ClockPort for FixedClock {
    fn now_ms(&self) -> u64 {
        1_775_000_000_000
    }
}

struct MultiVersionChainHttp {
    chain: RefCell<Value>,
    keys: RefCell<Value>,
    chain_fetches: RefCell<usize>,
}

impl HttpPort for MultiVersionChainHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        assert_eq!(request.method, HttpMethod::Get);
        let body = if request
            .url
            .ends_with(&format!("/auth/device-states/{USER_ID}"))
        {
            *self.chain_fetches.borrow_mut() += 1;
            serde_json::to_vec(&*self.chain.borrow()).unwrap()
        } else if request.url.ends_with("/auth/device-state/keys") {
            serde_json::to_vec(&*self.keys.borrow()).unwrap()
        } else {
            return Err(PortError::Network(format!(
                "unexpected url: {}",
                request.url
            )));
        };
        Ok(HttpResponse {
            status: 200,
            headers: vec![HttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body,
        })
    }
}

pub(crate) fn make_test_derived(seed: [u8; 32]) -> DerivedIdentity {
    let keys = derive_identity_key_pairs(&seed).unwrap();
    let signing_fingerprint = hex_lower(&sha256_bytes(&keys.signing_public_key));
    DerivedIdentity {
        normalized_phrase: Zeroizing::new(String::new()),
        signing_fingerprint,
        keys,
    }
}

pub(crate) fn sign_device_state(mut state: Value, root_sk: &[u8]) -> (Value, String) {
    let art = artifact_from_json(&state).unwrap();
    let (bytes, hash) = read_artifact(Some(&art), "state", |v| {
        let st = UserDeviceState::normalize(v)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>((
            st.signing_bytes()?,
            hex_lower(&st.hash()?),
        ))
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&bytes, root_sk, &[], &[], true).unwrap();
    state
        .as_object_mut()
        .unwrap()
        .insert("signature".to_owned(), json!(encode_canonical_base64(&sig)));
    (state, hash)
}

pub(crate) fn hash_user_envelopes(envs: &Value) -> String {
    let art = artifact_from_json(envs).unwrap();
    read_artifact(Some(&art), "envs", |v| {
        let norm = normalize_user_key_envelopes(v)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&user_key_envelopes_hash(&norm)?))
    })
    .unwrap()
    .unwrap()
}

pub(crate) fn wrap_ep1_envelope(
    ep1: &[u8; 32],
    kind: &str,
    did: &Value,
    pk: &[u8],
    seed: u8,
) -> Value {
    let w = wrap_dek(
        ep1,
        &[DekRecipient {
            public_key: pk,
            encapsulation_seed: &[seed; 32],
        }],
    )
    .unwrap()
    .pop()
    .unwrap();
    json!({
        "recipientKind": kind, "deviceId": did,
        "recipientKeyFingerprint": hex_lower(&sha256_bytes(pk)),
        "kemCipherText": encode_canonical_base64(&w.kem_ciphertext),
        "wrappedKey": encode_canonical_base64(&w.wrapped_key),
    })
}

pub(crate) fn device_entry_json(id: &str, pk: &[u8], kem: &[u8]) -> Value {
    json!({
        "deviceId": id, "signingKeyFingerprint": hex_lower(&sha256_bytes(pk)),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(kem)),
        "addedAt": NOW, "encryptedLabel": Value::Null, "encryptedDescriptor": Value::Null,
    })
}

pub(crate) fn chain_link_json(st: &Value, did: &str, pk: &[u8], kem: &[u8], uepk: &Value) -> Value {
    json!({
        "state": st,
        "addedDeviceKeys": [{
            "deviceId": did,
            "signingPublicKey": encode_canonical_base64(pk),
            "encapsulationPublicKey": encode_canonical_base64(kem),
        }],
        "userEncryptionPublicKey": uepk,
    })
}

pub(crate) fn device_state_json(
    ver: u32,
    prev: &Value,
    devs: &Value,
    envs: &Value,
    fps: (&str, &str, &str),
) -> Value {
    let (root_sign_fp, root_rec_fp, user_enc_fp) = fps;
    json!({
        "suite": USER_DEVICE_STATE_SUITE, "userId": USER_ID, "version": ver,
        "prevStateHash": prev, "keyEpoch": 1, "rootSigningKeyFingerprint": root_sign_fp,
        "rootRecoveryKeyFingerprint": root_rec_fp, "userEncryptionKeyFingerprint": user_enc_fp,
        "devices": devs, "keyEnvelopesHash": hash_user_envelopes(envs),
        "sealedUserKeyringHash": Value::Null, "signedAt": NOW,
        "signerKind": "root", "signerDeviceId": Value::Null, "signerKeyFingerprint": root_sign_fp,
    })
}

pub(super) struct ThreeDeviceFixture {
    pub(super) derived: DerivedIdentity,
    pub(super) h1: String,
    h2: String,
    h3: String,
    d2_id: &'static str,
    d3_id: &'static str,
    d2_fp: String,
    d3_fp: String,
    pub(super) link1: Value,
    link2: Value,
    link3: Value,
    pub(super) envs1: Value,
    envs2: Value,
    envs3: Value,
}

pub(super) fn build_three_device_fixture() -> ThreeDeviceFixture {
    let derived = make_test_derived([0x51; 32]);
    let root_sign_fp = derived.signing_fingerprint.clone();
    let root_rec_fp = hex_lower(&sha256_bytes(&derived.keys.encapsulation_public_key));
    let d2_id = "44444444-4444-4444-8444-444444444444";
    let d3_id = "33333333-3333-4333-8333-333333333333";
    let (p1, _) = ml_dsa87_keygen(&[0x52; 32]).unwrap();
    let (k1, _) = ml_kem1024_keygen(&[0x53; 64]).unwrap();
    let (p2, _) = ml_dsa87_keygen(&[0x54; 32]).unwrap();
    let (k2, _) = ml_kem1024_keygen(&[0x55; 64]).unwrap();
    let (p3, _) = ml_dsa87_keygen(&[0x56; 32]).unwrap();
    let (k3, _) = ml_kem1024_keygen(&[0x57; 64]).unwrap();
    let ep1 = [0x58_u8; 32];
    let ep1_pair = derive_user_encryption_key_pair(&ep1).unwrap();
    let u_fp = compute_user_encryption_key_fingerprint(&ep1).unwrap();
    let e1 = wrap_ep1_envelope(&ep1, "device", &json!(DEVICE_ID), &k1, 1);
    let e2 = wrap_ep1_envelope(&ep1, "device", &json!(d2_id), &k2, 2);
    let e3 = wrap_ep1_envelope(&ep1, "device", &json!(d3_id), &k3, 3);
    let er = wrap_ep1_envelope(
        &ep1,
        "recovery",
        &Value::Null,
        &derived.keys.encapsulation_public_key,
        4,
    );
    let (envs1, envs2, envs3) = (
        json!([e1.clone(), er.clone()]),
        json!([e1.clone(), e2.clone(), er.clone()]),
        json!([e1, e2, e3, er]),
    );
    let (d1, d2, d3) = (
        device_entry_json(DEVICE_ID, &p1, &k1),
        device_entry_json(d2_id, &p2, &k2),
        device_entry_json(d3_id, &p3, &k3),
    );
    let fps = (root_sign_fp.as_str(), root_rec_fp.as_str(), u_fp.as_str());
    let (s1, h1) = sign_device_state(
        device_state_json(1, &Value::Null, &json!([d1.clone()]), &envs1, fps),
        &derived.keys.signing_secret_key,
    );
    let (s2, h2) = sign_device_state(
        device_state_json(2, &json!(h1), &json!([d1.clone(), d2.clone()]), &envs2, fps),
        &derived.keys.signing_secret_key,
    );
    let (s3, h3) = sign_device_state(
        device_state_json(3, &json!(h2), &json!([d1, d2, d3]), &envs3, fps),
        &derived.keys.signing_secret_key,
    );
    let ep1_pk = json!(encode_canonical_base64(&ep1_pair.public_key));
    ThreeDeviceFixture {
        derived,
        h1,
        h2,
        h3,
        d2_id,
        d3_id,
        d2_fp: hex_lower(&sha256_bytes(&p2)),
        d3_fp: hex_lower(&sha256_bytes(&p3)),
        link1: chain_link_json(&s1, DEVICE_ID, &p1, &k1, &ep1_pk),
        link2: chain_link_json(&s2, d2_id, &p2, &k2, &Value::Null),
        link3: chain_link_json(&s3, d3_id, &p3, &k3, &Value::Null),
        envs1,
        envs2,
        envs3,
    }
}

fn set_server_chain(
    client: &mut SyncHttpClient<'_, MultiVersionChainHttp, FixedClock>,
    ver: u32,
    hash: &str,
    links: &[Value],
    envs: &Value,
) {
    *client.http_mut().chain.borrow_mut() =
        json!({ "head": { "version": ver, "stateHash": hash }, "links": links });
    *client.http_mut().keys.borrow_mut() = json!({
        "head": { "version": ver, "stateHash": hash },
        "keyEnvelopes": envs,
        "sealedUserKeyring": Value::Null,
    });
}

fn assert_forged_and_stranger_fail_closed(
    sync: &mut CliSyncSession,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, MultiVersionChainHttp, FixedClock>,
    fx: &ThreeDeviceFixture,
    refresh_ctx: &SessionRefreshContext<'_>,
) {
    let fetches_before = *client.http_mut().chain_fetches.borrow();
    let forged_did = format!("device:{}:{}", fx.d3_id, "f".repeat(64));
    assert!(
        sync.resolve_signer_key(
            store.db_mut(),
            client,
            crate::online_sync_keys::SignerKeyQuery::new(
                ORG_PERSONAL,
                USER_ID,
                &forged_did,
                &fx.d3_fp,
            ),
            NOW,
        )
        .is_err()
    );
    let fetches_after_first = *client.http_mut().chain_fetches.borrow();
    assert_eq!(fetches_after_first, fetches_before + 1);
    assert!(
        sync.resolve_signer_key(
            store.db_mut(),
            client,
            crate::online_sync_keys::SignerKeyQuery::new(
                ORG_PERSONAL,
                USER_ID,
                &forged_did,
                &fx.d3_fp,
            ),
            NOW,
        )
        .is_err()
    );
    assert_eq!(
        *client.http_mut().chain_fetches.borrow(),
        fetches_after_first,
        "repeated forged state hash must not refetch"
    );

    let stranger_rec = classify_seed_stale_error(&conflict(
        Some("user_key_epoch_stale"),
        json!({ "userIds": ["stranger-uid"] }),
    ))
    .unwrap();
    assert!(
        !refresh_session_chains_and_policies(
            sync,
            store.db_mut(),
            client,
            refresh_ctx,
            &stranger_rec,
        )
        .unwrap(),
        "stranger userIds must not trigger retry"
    );

    let missing_rec = classify_seed_stale_error(&CliError::Sync(SyncError::Crypto(format!(
        "missing trusted ML-DSA-87 public key for signer {USER_ID}/{forged_did}/{}",
        fx.d3_fp
    ))))
    .unwrap();
    assert!(
        !refresh_session_chains_and_policies(
            sync,
            store.db_mut(),
            client,
            refresh_ctx,
            &missing_rec,
        )
        .unwrap(),
        "forged missing signer without chain advance must stop retrying"
    );
}

fn resolve_device_signer(
    sync: &mut CliSyncSession,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, MultiVersionChainHttp, FixedClock>,
    device_id: &str,
    state_hash: &str,
    fp: &str,
) -> Result<Vec<u8>, CliError> {
    let signer = format!("device:{device_id}:{state_hash}");
    sync.resolve_signer_key(
        store.db_mut(),
        client,
        crate::online_sync_keys::SignerKeyQuery::new(ORG_PERSONAL, USER_ID, &signer, fp),
        NOW,
    )
}

impl MultiVersionChainHttp {
    fn from_v1(fx: &ThreeDeviceFixture) -> Self {
        Self {
            chain: RefCell::new(json!({
                "head": { "version": 1, "stateHash": fx.h1 },
                "links": [fx.link1],
            })),
            keys: RefCell::new(json!({
                "head": { "version": 1, "stateHash": fx.h1 },
                "keyEnvelopes": fx.envs1,
                "sealedUserKeyring": Value::Null,
            })),
            chain_fetches: RefCell::new(0),
        }
    }
}

#[test]
fn cli_session_refreshes_sequential_new_devices_and_rejects_stranger_or_forged_refresh() {
    let fx = build_three_device_fixture();
    let clock = FixedClock;
    let crypto = PureRustBulkCrypto;
    let mut http = MultiVersionChainHttp::from_v1(&fx);
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.derived.signing_fingerprint,
        1,
    )
    .unwrap();
    let mut client = SyncHttpClient::new(ORIGIN, &mut http, &clock).unwrap();
    client
        .set_session(SessionContext {
            token: "tok-1".to_owned(),
            issued_at_ms: 1,
            login_ws_ticket: None,
            user_id: USER_ID.to_owned(),
        })
        .unwrap();
    let mut sync = CliSyncSession::bootstrap(
        store.db_mut(),
        &mut client,
        &crypto,
        crate::online_sync_keys::BootstrapSessionParams {
            derived: &fx.derived,
            own_user_id: USER_ID,
            organization_id: ORG_PERSONAL,
            own_peer_id: 101,
            now_iso: NOW,
        },
    )
    .unwrap();

    set_server_chain(
        &mut client,
        2,
        &fx.h2,
        &[fx.link1.clone(), fx.link2.clone()],
        &fx.envs2,
    );
    assert!(
        resolve_device_signer(
            &mut sync,
            &mut store,
            &mut client,
            fx.d2_id,
            &fx.h2,
            &fx.d2_fp
        )
        .is_ok()
    );

    set_server_chain(
        &mut client,
        3,
        &fx.h3,
        &[fx.link1.clone(), fx.link2.clone(), fx.link3.clone()],
        &fx.envs3,
    );
    let d3_err = resolve_device_signer(
        &mut sync,
        &mut store,
        &mut client,
        fx.d3_id,
        &fx.h3,
        &fx.d3_fp,
    )
    .unwrap_err();
    let d3_recovery = classify_seed_stale_error(&d3_err).unwrap();
    assert_eq!(d3_recovery.user_ids, vec![USER_ID.to_owned()]);
    assert_eq!(d3_recovery.user_gate, UserRefreshGate::KnownUserMustAdvance);
    let refresh_ctx = SessionRefreshContext {
        derived: &fx.derived,
        own_user_id: USER_ID,
        organization_id: ORG_PERSONAL,
        resync_org_policy: false,
        now_iso: NOW,
    };
    assert!(
        refresh_session_chains_and_policies(
            &mut sync,
            store.db_mut(),
            &mut client,
            &refresh_ctx,
            &d3_recovery,
        )
        .unwrap()
    );
    assert!(
        resolve_device_signer(
            &mut sync,
            &mut store,
            &mut client,
            fx.d3_id,
            &fx.h3,
            &fx.d3_fp
        )
        .is_ok()
    );
    assert_forged_and_stranger_fail_closed(&mut sync, &mut store, &mut client, &fx, &refresh_ctx);
    store.close_now();
}
