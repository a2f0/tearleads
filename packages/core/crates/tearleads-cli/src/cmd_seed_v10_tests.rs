#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use tearleads_client::repos::org_read_model::{OrgContainerGrantRow, OrgContainerGrantSubject};
use tearleads_core::canonical::StringMap;
use tearleads_engine::seed::documents::ContinuityFolder;
use tearleads_engine::seed::roster::RosterSeedReport;
use tearleads_engine::seed::runner::SeedContinuityOnlineReport;
use tearleads_engine::seed::spec::{SeedFolderAccess, SeedFolderGrant, SeedFolderGrantSubject};
use tearleads_engine::sync::mutations::GroupPrincipalPolicyRef;
use tearleads_host::targets::TargetName;

use crate::args::GlobalOptions;
use crate::cmd_seed_additions::{MemberAdditionsReport, OrderedAuthorTasks, PendingMemberTask};
use crate::cmd_seed_delegated_grants::{
    DelegatedGrantsScope, DelegatedOwnerRef, PendingDelegatedGrant,
    collect_pending_delegated_grants,
};
use crate::cmd_seed_report::{SeedRunSummary, report_seed_summary};
use crate::cmd_seed_v9::SeedV9Report;
use crate::test_support::MockIo;

#[test]
fn ordered_author_tasks_preserves_first_seen_order_and_groups_repeats() {
    let task = |text: &str| PendingMemberTask::Note {
        local_id: "loc-1".to_owned(),
        document_id: "doc-1".to_owned(),
        text: text.to_owned(),
    };
    let mut grouped = OrderedAuthorTasks::default();
    assert!(grouped.is_empty());
    for (author, line) in [
        ("rosa-reyes", "- Rosa"),
        ("carlos-reyes", "- Carlos 1"),
        ("daniel-okafor", "- Daniel"),
        ("theo-reyes", "- Theo"),
        ("carlos-reyes", "- Carlos 2"),
    ] {
        grouped.push(author, task(line));
    }
    assert_eq!(grouped.len(), 4);
    let entries: Vec<(String, usize)> = grouped
        .into_iter()
        .map(|(author, tasks)| (author, tasks.len()))
        .collect();
    assert_eq!(
        entries,
        vec![
            ("rosa-reyes".to_owned(), 1),
            ("carlos-reyes".to_owned(), 2),
            ("daniel-okafor".to_owned(), 1),
            ("theo-reyes".to_owned(), 1),
        ]
    );
}

fn empty_folder(name: &str, grants: Vec<SeedFolderGrant>) -> ContinuityFolder {
    ContinuityFolder {
        name: name.to_owned(),
        icon: None,
        favorite: false,
        grants,
        notes: Vec::new(),
        files: Vec::new(),
        calendars: Vec::new(),
        linked_documents: Vec::new(),
        primary_document: None,
        folders: Vec::new(),
    }
}

fn sample_delegated_folders() -> Vec<ContinuityFolder> {
    vec![
        empty_folder(
            "Pepper",
            vec![
                SeedFolderGrant::group("Family", SeedFolderAccess::Write),
                SeedFolderGrant {
                    subject: SeedFolderGrantSubject::Group("Neighbors".to_owned()),
                    access: SeedFolderAccess::Read,
                    granted_by: Some("daniel-okafor".to_owned()),
                },
            ],
        ),
        empty_folder(
            "Porch Workshop",
            vec![SeedFolderGrant {
                subject: SeedFolderGrantSubject::User("sam-whitfield".to_owned()),
                access: SeedFolderAccess::Write,
                granted_by: Some("daniel-okafor".to_owned()),
            }],
        ),
    ]
}

#[test]
fn collect_pending_delegated_grants_filters_existing_and_preserves_order() {
    let folders = sample_delegated_folders();
    let existing = vec![OrgContainerGrantRow {
        subject: OrgContainerGrantSubject::Group {
            id: "grp-neighbors".to_owned(),
        },
        access_level: "read".to_owned(),
        container_id: "ctr-pepper".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: Some("ctr-root".to_owned()),
        metadata_access_state_hash: "h".to_owned(),
        metadata_access_epoch: 1,
        metadata_document_id: None,
        sort_order: 0,
        depth: 1,
        is_builtin: false,
        created_at: "2026-04-01T00:00:00.000Z".to_owned(),
        updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
    }];
    let mut sam = crate::cmd_seed_external_shares::tests::sample_member(1);
    sam.user_id = "u-sam".to_owned();
    let mut members = StringMap::new();
    let _ = members.insert("sam-whitfield".to_owned(), sam);
    let mut group_policies = StringMap::new();
    let _ = group_policies.insert(
        "Neighbors".to_owned(),
        GroupPrincipalPolicyRef {
            principal_id: "grp-neighbors".to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: "h".to_owned(),
            key_fingerprint: "fp".to_owned(),
            encapsulation_public_key_b64: "pk".to_owned(),
            member_user_ids: Vec::new(),
            member_identities: StringMap::new(),
            historical_heads: Vec::new(),
        },
    );
    let mut folder_ids = StringMap::new();
    let _ = folder_ids.insert("folder/0".to_owned(), "ctr-pepper".to_owned());
    let _ = folder_ids.insert("folder/1".to_owned(), "ctr-porch".to_owned());

    let scope = DelegatedGrantsScope {
        target: TargetName::Development,
        api_origin: "http://127.0.0.1:8787",
        owner: DelegatedOwnerRef {
            user_id: "u-maya",
            signing_fp: "fp-maya",
            org_id: "org-1",
            signing_sk: &[0_u8; 32],
        },
        org_metadata_container_id: "ctr-meta",
        roster_profile_container_id: "ctr-roster",
        pre_existing_grants: &existing,
        registered_members: &members,
        group_policies_by_name: &group_policies,
        folder_ids_by_path: &folder_ids,
    };
    let mut order = Vec::new();
    let mut by_admin: BTreeMap<String, Vec<PendingDelegatedGrant>> = BTreeMap::new();
    collect_pending_delegated_grants(&folders, "", &scope, &mut order, &mut by_admin);
    assert_eq!(order, vec!["daniel-okafor".to_owned()]);
    let tasks = &by_admin["daniel-okafor"];
    // Pepper/Neighbors already exists in `existing`, so only Porch Workshop/sam-whitfield remains.
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].folder_id, "ctr-porch");
}

#[test]
fn report_seed_summary_prints_promoted_admins_and_user_grants() {
    let summary = SeedRunSummary {
        report: SeedContinuityOnlineReport {
            folders_created: 2,
            folder_notes_seeded: 2,
            grants_created: 1,
            user_grants_created: 2,
            roster: Some(RosterSeedReport {
                members: 3,
                groups: 1,
                admins_promoted: 1,
                ..RosterSeedReport::default()
            }),
            ..SeedContinuityOnlineReport::default()
        },
        v9: SeedV9Report::default(),
        additions: MemberAdditionsReport {
            note_additions: 1,
            file_edits: 0,
            moved_docs: 0,
        },
        root_docs_total: 4,
    };
    let mut io = MockIo::new();
    report_seed_summary(&GlobalOptions::default(), &summary, &mut io).unwrap();
    let joined = String::from_utf8(io.stdout).unwrap();
    assert!(joined.contains("Seeded 3 roster members in 1 group (1 member promoted to admin)."));
    assert!(joined.contains("1 new group grant, 2 new user grants"));
}

#[test]
fn ordered_org_group_ids_always_places_admins_group_first() {
    use tearleads_engine::admin::policy_types::{
        OrganizationAuthorityDescriptor, PrincipalHeadRef,
    };

    use crate::online_sync_policy::ordered_org_group_ids;

    let head = |id: &str| PrincipalHeadRef {
        principal_type: "group".to_owned(),
        principal_id: id.to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash: "a".repeat(64),
        key_fingerprint: "b".repeat(64),
    };
    let desc = OrganizationAuthorityDescriptor {
        organization_id: "org-1".to_owned(),
        admin_group_id: "grp-admins".to_owned(),
        member_group_id: "grp-members".to_owned(),
        group_heads: vec![head("grp-family"), head("grp-members"), head("grp-admins")],
    };
    assert_eq!(
        ordered_org_group_ids(&desc),
        vec![
            "grp-admins".to_owned(),
            "grp-family".to_owned(),
            "grp-members".to_owned(),
        ]
    );
}

fn sample_org_and_admins_bundles(
    admins_hash: &str,
    admins_fp: &str,
) -> (serde_json::Value, serde_json::Value) {
    use serde_json::json;
    use tearleads_engine::admin::policy_types::{
        OrganizationAuthorityDescriptor, PrincipalHeadRef, encode_organization_authority_descriptor,
    };

    let desc = OrganizationAuthorityDescriptor {
        organization_id: "org-1".to_owned(),
        admin_group_id: "grp-admins".to_owned(),
        member_group_id: "grp-members".to_owned(),
        group_heads: vec![
            PrincipalHeadRef {
                principal_type: "group".to_owned(),
                principal_id: "grp-admins".to_owned(),
                version: 2,
                key_epoch: 1,
                state_hash: admins_hash.to_owned(),
                key_fingerprint: admins_fp.to_owned(),
            },
            PrincipalHeadRef {
                principal_type: "group".to_owned(),
                principal_id: "grp-members".to_owned(),
                version: 1,
                key_epoch: 1,
                state_hash: "6".repeat(64),
                key_fingerprint: "7".repeat(64),
            },
        ],
    };
    let payload_ct = encode_organization_authority_descriptor(&desc).unwrap();
    let org_bundle = json!({
        "previousStates": [],
        "currentState": {
            "principalType": "organization",
            "principalId": "org-1",
            "version": 2,
            "keyEpoch": 1,
            "stateHash": "3".repeat(64),
            "keyFingerprint": "4".repeat(64),
            "signerUserId": "u-founder"
        },
        "currentPayload": { "ciphertext": payload_ct }
    });
    let admins_bundle = json!({
        "previousStates": [{
            "state": {
                "principalType": "group",
                "principalId": "grp-admins",
                "version": 1,
                "keyEpoch": 1,
                "stateHash": "5".repeat(64),
                "keyFingerprint": admins_fp,
                "signerUserId": "u-founder"
            },
            "projection": [{ "userId": "u-founder", "role": "admin" }]
        }],
        "currentState": {
            "principalType": "group",
            "principalId": "grp-admins",
            "version": 2,
            "keyEpoch": 1,
            "stateHash": admins_hash,
            "keyFingerprint": admins_fp,
            "signerUserId": "u-founder"
        },
        "currentProjection": [
            { "userId": "u-founder", "role": "admin" },
            { "userId": "u-dan", "role": "admin" }
        ]
    });
    (org_bundle, admins_bundle)
}

fn single_state_admins_bundle(
    version: u64,
    state_hash: &str,
    admins_fp: &str,
    signer: &str,
) -> serde_json::Value {
    serde_json::json!({
        "previousStates": [],
        "currentState": {
            "principalType": "group",
            "principalId": "grp-admins",
            "version": version,
            "keyEpoch": 1,
            "stateHash": state_hash,
            "keyFingerprint": admins_fp,
            "signerUserId": signer
        },
        "currentProjection": [{ "userId": signer, "role": "admin" }]
    })
}

#[test]
fn verified_org_admins_for_group_checks_directory_head_and_founder() {
    use crate::online_sync_keys::CliSyncSession;
    use crate::online_sync_policy::verified_org_admins_for_group;

    let admins_hash = "1".repeat(64);
    let admins_fp = "2".repeat(64);
    let (org_bundle, valid_admins_bundle) = sample_org_and_admins_bundles(&admins_hash, &admins_fp);

    let mut session = CliSyncSession::empty_for_test();
    session
        .verified_policy_bundles
        .insert(("organization".to_owned(), "org-1".to_owned()), org_bundle);
    session.verified_policy_bundles.insert(
        ("group".to_owned(), "grp-admins".to_owned()),
        valid_admins_bundle,
    );

    assert!(
        verified_org_admins_for_group(&session, "org-1", "group", "grp-admins")
            .unwrap()
            .is_none()
    );
    assert!(
        verified_org_admins_for_group(&session, "org-1", "group", "grp-family")
            .unwrap()
            .is_some()
    );

    let bad_hash = "f".repeat(64);
    let invalid_cases = [
        (
            single_state_admins_bundle(2, &admins_hash, &admins_fp, "u-eve"),
            "was not founded by the organization's founder",
        ),
        (
            single_state_admins_bundle(2, &bad_hash, &admins_fp, "u-founder"),
            "does not hold directory head version 2",
        ),
        (
            single_state_admins_bundle(1, &admins_hash, &admins_fp, "u-founder"),
            "does not hold directory head version 2",
        ),
    ];
    for (bundle, expected_msg) in invalid_cases {
        session
            .verified_policy_bundles
            .insert(("group".to_owned(), "grp-admins".to_owned()), bundle);
        let err = verified_org_admins_for_group(&session, "org-1", "group", "grp-family")
            .unwrap_err()
            .to_string();
        assert!(err.contains(expected_msg), "unexpected error: {err}");
    }
}

mod concurrent_pairing_tests {
    use std::cell::RefCell;

    use serde_json::{Value, json};
    use tearleads_client::ports::{
        ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
    };
    use tearleads_core::envelope::dek::{DekRecipient, WrappedDek, wrap_dek};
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
    use tearleads_core::transparency::{UnsignedRootIdentityPop, sign_root_identity_pop};
    use tearleads_engine::blobs::PureRustBulkCrypto;
    use tearleads_engine::seed::SeedError;
    use tearleads_engine::sync::crypto::{
        compute_user_encryption_key_fingerprint, derive_user_encryption_key_pair,
    };
    use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
    use tearleads_engine::sync::{artifact_from_json, hex_lower};
    use tearleads_host::account_store::NativeAccountStore;
    use tearleads_host::targets::TargetName;
    use zeroize::Zeroizing;

    use crate::cmd_seed_external_shares::{
        ExternalShareOwnerRef, resolve_live_owner_for_external_share,
    };
    use crate::cmd_seed_roster::load_roster_recipient_checkpoints;
    use crate::error::CliError;
    use crate::io_ctx::DerivedIdentity;
    use crate::online_sync_keys::CliSyncSession;
    use crate::online_sync_mock_crypto::{DEVICE_ID, NOW, ORG_PERSONAL, USER_ID};
    use crate::sync_transfer::{refresh_own_user_chain, stale_recipient_user_id};

    const ORIGIN: &str = "http://127.0.0.1:3001";

    struct FixedClock;
    impl ClockPort for FixedClock {
        fn now_ms(&self) -> u64 {
            1_775_000_000_000
        }
    }

    struct DynamicChainHttp {
        chain: RefCell<Value>,
        keys: RefCell<Value>,
        identity: Value,
    }
    impl HttpPort for DynamicChainHttp {
        fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
            assert_eq!(request.method, HttpMethod::Get);
            let body = if request
                .url
                .ends_with(&format!("/auth/device-states/{USER_ID}"))
            {
                serde_json::to_vec(&*self.chain.borrow()).unwrap()
            } else if request.url.ends_with("/auth/device-state/keys") {
                serde_json::to_vec(&*self.keys.borrow()).unwrap()
            } else if request
                .url
                .ends_with(&format!("/auth/user-identity/{USER_ID}"))
            {
                serde_json::to_vec(&self.identity).unwrap()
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

    struct TwoVersionChainFixture {
        owner_derived: DerivedIdentity,
        http: DynamicChainHttp,
        h1: String,
        h2: String,
        link_v1: Value,
        link_v2: Value,
        envs_v2: Value,
    }

    fn make_derived(seed: [u8; 32]) -> DerivedIdentity {
        let keys = derive_identity_key_pairs(&seed).unwrap();
        let signing_fingerprint = hex_lower(&sha256_bytes(&keys.signing_public_key));
        DerivedIdentity {
            normalized_phrase: Zeroizing::new(String::new()),
            signing_fingerprint,
            keys,
        }
    }

    fn sign_state(mut state: Value, root_sk: &[u8]) -> (Value, String) {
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

    fn hash_envs(envs: &Value) -> String {
        let art = artifact_from_json(envs).unwrap();
        read_artifact(Some(&art), "envs", |v| {
            let norm = normalize_user_key_envelopes(v)?;
            Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&user_key_envelopes_hash(
                &norm,
            )?))
        })
        .unwrap()
        .unwrap()
    }

    fn env_entry(kind: &str, dev_id: &Value, fp: &str, wrapped: &WrappedDek) -> Value {
        json!({
            "recipientKind": kind, "deviceId": dev_id, "recipientKeyFingerprint": fp,
            "kemCipherText": encode_canonical_base64(&wrapped.kem_ciphertext),
            "wrappedKey": encode_canonical_base64(&wrapped.wrapped_key),
        })
    }

    fn build_identity_payload(owner_derived: &DerivedIdentity, root_rec_fp: &str) -> Value {
        let pop = UnsignedRootIdentityPop::from_root_keys(
            USER_ID,
            ORIGIN,
            &owner_derived.keys.signing_public_key,
            &owner_derived.keys.encapsulation_public_key,
            NOW,
        )
        .and_then(|u| sign_root_identity_pop(u, &owner_derived.keys.signing_secret_key, &[], true))
        .and_then(|s| s.to_canonical_json())
        .unwrap();
        json!({
            "userId": USER_ID, "formatVersion": 1, "signingSuite": "ML-DSA-87",
            "signingPublicKey": encode_canonical_base64(&owner_derived.keys.signing_public_key),
            "signingKeyFingerprint": owner_derived.signing_fingerprint,
            "encapsulationSuite": "ML-KEM-1024",
            "encapsulationPublicKey": encode_canonical_base64(&owner_derived.keys.encapsulation_public_key),
            "encapsulationKeyFingerprint": root_rec_fp,
            "rootIdentityPop": serde_json::from_str::<Value>(&pop).unwrap(),
        })
    }

    fn build_two_version_chain_fixture() -> TwoVersionChainFixture {
        let owner_derived = make_derived([0x61_u8; 32]);
        let root_sign_fp = owner_derived.signing_fingerprint.clone();
        let root_rec_fp = hex_lower(&sha256_bytes(&owner_derived.keys.encapsulation_public_key));
        let (dev1_pk, _) = ml_dsa87_keygen(&[0x62; 32]).unwrap();
        let (dev1_kem, _) = ml_kem1024_keygen(&[0x63; 64]).unwrap();
        let (dev2_pk, _) = ml_dsa87_keygen(&[0x64; 32]).unwrap();
        let (dev2_kem, _) = ml_kem1024_keygen(&[0x65; 64]).unwrap();
        let dev2_id = "33333333-3333-4333-8333-333333333333";
        let ep1_secret = [0x66_u8; 32];
        let ep1_pair = derive_user_encryption_key_pair(&ep1_secret).unwrap();
        let user_enc_fp = compute_user_encryption_key_fingerprint(&ep1_secret).unwrap();
        let wrap = |pk: &[u8], seed: u8| {
            wrap_dek(
                &ep1_secret,
                &[DekRecipient {
                    public_key: pk,
                    encapsulation_seed: &[seed; 32],
                }],
            )
            .unwrap()
            .pop()
            .unwrap()
        };
        let e1 = env_entry(
            "device",
            &json!(DEVICE_ID),
            &hex_lower(&sha256_bytes(&dev1_kem)),
            &wrap(&dev1_kem, 0x11),
        );
        let e2 = env_entry(
            "device",
            &json!(dev2_id),
            &hex_lower(&sha256_bytes(&dev2_kem)),
            &wrap(&dev2_kem, 0x12),
        );
        let er = env_entry(
            "recovery",
            &Value::Null,
            &root_rec_fp,
            &wrap(&owner_derived.keys.encapsulation_public_key, 0x13),
        );
        let (envs_v1, envs_v2) = (json!([e1.clone(), er.clone()]), json!([e1, e2, er]));
        let dev_entry = |id: &str, pk: &[u8], kem: &[u8]| {
            json!({
                "deviceId": id, "signingKeyFingerprint": hex_lower(&sha256_bytes(pk)),
                "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(kem)),
                "addedAt": NOW, "encryptedLabel": Value::Null, "encryptedDescriptor": Value::Null,
            })
        };
        let (d1, d2) = (
            dev_entry(DEVICE_ID, &dev1_pk, &dev1_kem),
            dev_entry(dev2_id, &dev2_pk, &dev2_kem),
        );
        let base = |ver: u32, prev: Value, devs: Value, envs: &Value| {
            json!({
                "suite": USER_DEVICE_STATE_SUITE, "userId": USER_ID, "version": ver,
                "prevStateHash": prev, "keyEpoch": 1, "rootSigningKeyFingerprint": root_sign_fp,
                "rootRecoveryKeyFingerprint": root_rec_fp, "userEncryptionKeyFingerprint": user_enc_fp,
                "devices": devs, "keyEnvelopesHash": hash_envs(envs),
                "sealedUserKeyringHash": Value::Null, "signedAt": NOW,
                "signerKind": "root", "signerDeviceId": Value::Null, "signerKeyFingerprint": root_sign_fp,
            })
        };
        let (s1, h1) = sign_state(
            base(1, Value::Null, json!([d1.clone()]), &envs_v1),
            &owner_derived.keys.signing_secret_key,
        );
        let (s2, h2) = sign_state(
            base(2, json!(h1), json!([d1, d2]), &envs_v2),
            &owner_derived.keys.signing_secret_key,
        );
        let link_v1 = json!({
            "state": s1,
            "addedDeviceKeys": [{ "deviceId": DEVICE_ID, "signingPublicKey": encode_canonical_base64(&dev1_pk), "encapsulationPublicKey": encode_canonical_base64(&dev1_kem) }],
            "userEncryptionPublicKey": encode_canonical_base64(&ep1_pair.public_key),
        });
        let link_v2 = json!({
            "state": s2,
            "addedDeviceKeys": [{ "deviceId": dev2_id, "signingPublicKey": encode_canonical_base64(&dev2_pk), "encapsulationPublicKey": encode_canonical_base64(&dev2_kem) }],
            "userEncryptionPublicKey": Value::Null,
        });
        let http = DynamicChainHttp {
            chain: RefCell::new(
                json!({ "head": { "version": 1, "stateHash": h1 }, "links": [link_v1] }),
            ),
            keys: RefCell::new(
                json!({ "head": { "version": 1, "stateHash": h1 }, "keyEnvelopes": envs_v1, "sealedUserKeyring": Value::Null }),
            ),
            identity: build_identity_payload(&owner_derived, &root_rec_fp),
        };
        TwoVersionChainFixture {
            owner_derived,
            http,
            h1,
            h2,
            link_v1,
            link_v2,
            envs_v2,
        }
    }

    fn authed_client<'a>(
        http: &'a mut DynamicChainHttp,
        clock: &'a FixedClock,
        uid: &str,
        tok: &str,
        ts: u64,
    ) -> SyncHttpClient<'a, DynamicChainHttp, FixedClock> {
        let mut c = SyncHttpClient::new(ORIGIN, http, clock).unwrap();
        c.set_session(SessionContext {
            user_id: uid.to_owned(),
            token: tok.to_owned(),
            issued_at_ms: ts,
            login_ws_ticket: None,
        })
        .unwrap();
        c
    }

    fn assert_forged_root_rejected(
        http: &mut DynamicChainHttp,
        clock: &FixedClock,
        owner_ref: ExternalShareOwnerRef<'_>,
    ) {
        let forged_derived = make_derived([0x99; 32]);
        let forged_owner = ExternalShareOwnerRef {
            derived: &forged_derived,
            ..owner_ref
        };
        let mut forged_store =
            NativeAccountStore::open_ephemeral(TargetName::Development, "peer-fp-2", 3).unwrap();
        let mut forged_sync = CliSyncSession::empty_for_test();
        let forged_res = {
            let mut client = authed_client(http, clock, "peer-user", "tok-peer", 3);
            resolve_live_owner_for_external_share(
                forged_store.db_mut(),
                &mut client,
                &mut forged_sync,
                "org-peer",
                forged_owner,
                NOW,
            )
        };
        assert!(
            forged_res.is_err(),
            "mismatched pinned root key must reject server-served chain"
        );
        forged_store.close_now();
    }

    #[test]
    fn concurrent_device_pairing_mid_seed_refreshes_owner_chain_and_avoids_stale_user_error() {
        let mut fx = build_two_version_chain_fixture();
        let clock = FixedClock;
        let crypto = PureRustBulkCrypto;
        let mut owner_store = NativeAccountStore::open_ephemeral(
            TargetName::Development,
            &fx.owner_derived.signing_fingerprint,
            1,
        )
        .unwrap();
        let mut owner_sync = {
            let mut client = authed_client(&mut fx.http, &clock, USER_ID, "tok-1", 1);
            CliSyncSession::bootstrap(
                owner_store.db_mut(),
                &mut client,
                &crypto,
                crate::online_sync_keys::BootstrapSessionParams::new(
                    &fx.owner_derived,
                    USER_ID,
                    ORG_PERSONAL,
                    101,
                    NOW,
                ),
            )
            .unwrap()
        };
        let target = owner_sync.member_encryption_targets(ORG_PERSONAL);
        assert_eq!(target.get(USER_ID).unwrap().user_device_state_hash, fx.h1);

        // Android pairs mid-seed, advancing the server's device chain to version 2 (`h2`).
        *fx.http.chain.borrow_mut() = json!({
            "head": { "version": 2, "stateHash": fx.h2 },
            "links": [fx.link_v1, fx.link_v2],
        });
        *fx.http.keys.borrow_mut() = json!({
            "head": { "version": 2, "stateHash": fx.h2 },
            "keyEnvelopes": fx.envs_v2,
            "sealedUserKeyring": Value::Null,
        });

        let mut peer_store =
            NativeAccountStore::open_ephemeral(TargetName::Development, "peer-fp", 2).unwrap();
        let mut peer_sync = CliSyncSession::empty_for_test();
        let owner_ref = ExternalShareOwnerRef {
            user_id: USER_ID,
            organization_id: ORG_PERSONAL,
            device_id: "root",
            derived: &fx.owner_derived,
        };
        let (live_member, live_target) = {
            let mut client = authed_client(&mut fx.http, &clock, "peer-user", "tok-peer", 2);
            resolve_live_owner_for_external_share(
                peer_store.db_mut(),
                &mut client,
                &mut peer_sync,
                "org-peer",
                owner_ref,
                NOW,
            )
            .unwrap()
        };
        assert_eq!(live_member.user_device_state_hash, fx.h2);
        assert_eq!(live_target.user_device_state_hash, fx.h2);

        let checkpoints =
            load_roster_recipient_checkpoints(peer_store.db_mut(), "org-peer").unwrap();
        let stale_err = checkpoints.check_user(USER_ID, &fx.h1).unwrap_err();
        assert_eq!(
            stale_err.to_string(),
            format!("the state held for user {USER_ID} is stale")
        );
        assert_eq!(
            stale_recipient_user_id(&CliError::Seed(SeedError::Sync(stale_err))),
            Some(USER_ID.to_owned())
        );
        checkpoints.check_target(&live_target).unwrap();

        {
            let mut client = authed_client(&mut fx.http, &clock, USER_ID, "tok-1", 1);
            refresh_own_user_chain(
                &mut owner_sync,
                owner_store.db_mut(),
                &mut client,
                &crypto,
                &fx.owner_derived,
                USER_ID,
                NOW,
            )
            .unwrap();
        }
        let target = owner_sync.member_encryption_targets(ORG_PERSONAL);
        assert_eq!(target.get(USER_ID).unwrap().user_device_state_hash, fx.h2);
        assert_forged_root_rejected(&mut fx.http, &clock, owner_ref);
        owner_store.close_now();
        peer_store.close_now();
    }
}
