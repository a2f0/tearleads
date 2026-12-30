#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! A server that invents an identity, with a device chain, for a member whose keys
//! this install has not pinned. The signed entry names the member's real identity.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::admin_group_commit_fixtures::TEAM;
use super::admin_policy_tests::snapshot_from_output;
use super::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, CAROL, DAVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, ORIGIN, RosterUser,
    add_member, init_group,
};
use crate::admin::http::AdminHttpClient;
use crate::admin::policy_history::{
    PrincipalHistoryFetchRequest, VerifiedPrincipalHistorySummary,
    fetch_and_verify_principal_policy_history,
};
use crate::admin::policy_mutations::{PrincipalMemberEnvelope, unwrap_principal_secret_with_key};
use crate::admin::policy_mutations_ops::{
    GroupPolicyUpdateContext, InitialOrgPolicyInput, RemoveGroupMemberInput,
    build_initial_organization_policy, build_remove_group_member_policy,
};
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
use crate::sync::device_chain::{SyncUserDeviceChainParams, sync_user_device_chain};
use crate::sync::http::SessionContext;
use crate::sync::mutations::{CallerUnwrapKeys, UserEncryptionTarget};
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::tests::sync_container_test_helpers::SplitMixRng;
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::{SyncError, auth::fetch_and_pin_user_identity, hex_lower};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const CLOCK: FixedClock = FixedClock(1_775_100_000_000);

/// A server that answers as it was told, and keeps what it is sent.
pub(crate) struct DishonestServer {
    pub(crate) answers: MockRosterHttp,
    /// The body of each request that would change something.
    pub(crate) sent: Vec<Value>,
}

impl HttpPort for DishonestServer {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        if request.method == HttpMethod::Get {
            return self.answers.send(request);
        }
        self.sent
            .push(serde_json::from_slice(&request.body).unwrap());
        Ok(json_resp(503, &json!({ "error": "kept" })))
    }
}

/// Alice's organization with a team: she and Dave administer the team, and Carol is a
/// member of it. Alice's install has only pinned herself.
pub(crate) struct Team {
    pub(crate) alice: RosterUser,
    pub(crate) carol: RosterUser,
    pub(crate) dave: RosterUser,
    /// Whom the server can pass off as Dave. The key is a later one than the signed
    /// policy has for him, which makes a rotation give his groups a new key.
    pub(crate) invented: RosterUser,
    pub(crate) directory: SignedPrincipalPolicyOutput,
    pub(crate) db: NativeSqliteConnection,
    pub(crate) server: DishonestServer,
    _dir: TempTestDir,
}

impl Team {
    pub(crate) fn new(name: &str) -> Self {
        Self::founded(name, false)
    }

    /// The same team after Dave was removed from it. He still is in Members.
    pub(crate) fn without_dave(name: &str) -> Self {
        Self::founded(name, true)
    }

    fn founded(name: &str, dave_left: bool) -> Self {
        let mut rng = TestRng(51);
        let alice = RosterUser::create(&mut rng, ALICE);
        let carol = RosterUser::create(&mut rng, CAROL);
        let dave = RosterUser::create(&mut rng, DAVE);
        let invented = RosterUser::create_at_key_epoch(&mut TestRng(52), DAVE, 2);
        assert_ne!(dave.bundle_fp, invented.bundle_fp);
        let keys = [&alice, &carol, &dave, &invented].map(|user| &user.enc_sk);
        assert_eq!(keys.into_iter().collect::<BTreeSet<_>>().len(), 4);
        let signer = alice.root_signer();
        let mut team = group_of(
            &mut rng,
            TEAM,
            &alice,
            &[(&dave, "admin"), (&carol, "member")],
        );
        if dave_left {
            let removal = dave_leaves(&team[2], [&alice, &dave, &carol]);
            team.push(removal);
        }
        let admins = init_group(&mut rng, &signer, ADMIN_GRP, &alice);
        let others = [(&dave, "member"), (&carol, "member")];
        let members = group_of(&mut rng, MEMBER_GRP, &alice, &others);
        let directory = build_initial_organization_policy(
            &mut rng,
            &signer,
            &InitialOrgPolicyInput {
                organization_id: ORG_ID,
                admin_group_id: ADMIN_GRP,
                member_group_id: MEMBER_GRP,
                group_heads: &[&admins, &members[2], &team[team.len() - 1]]
                    .map(|policy| policy.head.clone()),
                founder_projection: &alice.projection("admin"),
                founder_target: &alice.target(),
                signed_at: NOW_ISO,
            },
        )
        .unwrap();

        let dir = TempTestDir::new(name);
        let mut db = open_chacha_db(&dir, "engine.db", 0x21);
        let own = alice.pin(IdentityPinProvenance::SelfPin);
        let _ = upsert_trusted_user_identity_pin(&mut db, &own).unwrap();
        let mut answers = MockRosterHttp::new();
        answers.register_user(&alice);
        answers.register_user(&carol);
        answers.register_policy("group", ADMIN_GRP, &[&admins]);
        for (id, states) in [(MEMBER_GRP, &members), (TEAM, &team)] {
            answers.register_policy("group", id, &states.iter().collect::<Vec<_>>());
        }
        answers.register_policy("organization", ORG_ID, &[&directory]);
        let mut team = Self {
            alice,
            carol,
            dave,
            invented,
            directory,
            db,
            server: DishonestServer {
                answers,
                sent: Vec::new(),
            },
            _dir: dir,
        };
        for principal in [
            ("organization", ORG_ID),
            ("group", ADMIN_GRP),
            ("group", MEMBER_GRP),
            ("group", TEAM),
        ] {
            let alice = root_key(&team.alice);
            let _ = team.read_policy(principal, &[alice]).unwrap();
        }
        team
    }

    /// The server answers for Dave with his own keys, or with the ones it invented.
    pub(crate) fn serve_dave(&mut self, invented: bool) {
        let dave = if invented { &self.invented } else { &self.dave };
        self.server.answers.register_user(dave);
    }

    /// Alice's session, with her install's database.
    pub(crate) fn session(
        &mut self,
    ) -> (
        &mut NativeSqliteConnection,
        AdminHttpClient<'_, DishonestServer, FixedClock>,
    ) {
        let mut client = AdminHttpClient::new(ORIGIN, &mut self.server, &CLOCK).unwrap();
        let session = SessionContext {
            user_id: ALICE.to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: CLOCK.0,
            login_ws_ticket: None,
        };
        client.set_session(session).unwrap();
        (&mut self.db, client)
    }

    /// Reads a user as the page does: the identity first, pinned as observed, and
    /// then the devices that it signed.
    pub(crate) fn resolve(&mut self, user_id: &str) -> UserEncryptionTarget {
        let (db, mut client) = self.session();
        let client = client.as_sync_client_mut();
        let observed = IdentityPinProvenance::Observed;
        let pin = fetch_and_pin_user_identity(db, client, user_id, observed, NOW_ISO).unwrap();
        let synced = sync_user_device_chain(
            db,
            client,
            SyncUserDeviceChainParams {
                user_id,
                root_signing_public_key: &decode_canonical_base64(&pin.signing_public_key).unwrap(),
                root_recovery_public_key: &decode_canonical_base64(&pin.encapsulation_public_key)
                    .unwrap(),
                starting_chain: None,
                now_iso: NOW_ISO,
            },
        )
        .unwrap();
        let epoch = synced.advance.opened_key_epochs.last().unwrap();
        let public_key = decode_canonical_base64(&epoch.user_encryption_public_key).unwrap();
        UserEncryptionTarget {
            user_id: user_id.to_owned(),
            user_device_state_hash: synced.chain.head_state_hash.unwrap(),
            user_key_epoch: u32::try_from(synced.chain.key_epoch_fingerprints.len()).unwrap(),
            key_fingerprint: hex_lower(&sha256_bytes(&public_key)),
            public_key,
        }
    }

    pub(crate) fn read_policy(
        &mut self,
        (principal_type, principal_id): (&str, &str),
        signers: &[PrincipalPolicySignerKey],
    ) -> Result<VerifiedPrincipalHistorySummary, SyncError> {
        let (db, mut client) = self.session();
        fetch_and_verify_principal_policy_history(
            db,
            &mut client,
            &PrincipalHistoryFetchRequest {
                organization_id: ORG_ID,
                principal_type,
                principal_id,
                pinned_state_hash: None,
                signers,
                external_authority: None,
                expected_references: &[],
                now_iso: NOW_ISO,
                now_epoch_ms: 1_775_100_000_000,
                stage_id: None,
            },
        )
    }
}

/// The states of a group that Alice made and that `others` joined one by one.
fn group_of(
    rng: &mut TestRng,
    group_id: &str,
    alice: &RosterUser,
    others: &[(&RosterUser, &str)],
) -> Vec<SignedPrincipalPolicyOutput> {
    let signer = alice.root_signer();
    let mut entries = vec![(alice, "admin")];
    let mut states = vec![init_group(rng, &signer, group_id, alice)];
    for joins in others {
        let last = &states[states.len() - 1];
        let next = add_member(rng, &signer, last, &entries, *joins, &alice.enc_sk);
        entries.push(*joins);
        states.push(next);
    }
    states
}

/// The state of the team after Alice removed Dave from it.
fn dave_leaves(
    team: &SignedPrincipalPolicyOutput,
    [alice, dave, carol]: [&RosterUser; 3],
) -> SignedPrincipalPolicyOutput {
    let entries = [(alice, "admin"), (dave, "admin"), (carol, "member")];
    let entries = entries.map(|(user, role)| user.projection(role));
    let removal = RemoveGroupMemberInput {
        context: GroupPolicyUpdateContext {
            current: &snapshot_from_output(team, entries.to_vec(), vec![]),
            external_authority: None,
            signed_at: NOW_ISO,
            container_mutations: None,
        },
        removed_user_id: DAVE,
        remaining_member_targets: &[alice.target(), carol.target()],
        admin_group_id: ADMIN_GRP,
    };
    // `TestRng` repeats itself soon, and the group needs a key it never had.
    let rng = &mut SplitMixRng(53);
    build_remove_group_member_policy(rng, &alice.root_signer(), &removal).unwrap()
}

pub(crate) fn root_key(user: &RosterUser) -> PrincipalPolicySignerKey {
    PrincipalPolicySignerKey {
        user_id: user.user_id.to_owned(),
        signing_key_fingerprint: hex_lower(&sha256_bytes(&user.root.signing_public_key)),
        signing_public_key: user.root.signing_public_key.clone(),
    }
}

/// What `user` opens keys with.
pub(crate) fn unwrap_keys(user: &RosterUser) -> CallerUnwrapKeys {
    CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: StringMap::from([(
            hex_lower(&sha256_bytes(&user.enc_pk)),
            Zeroizing::new(user.enc_sk.clone()),
        )]),
        group_secret_keys_by_epoch_id: StringMap::new(),
    }
}

/// Whether `user` can open the key of the policy that `request` signs.
pub(crate) fn opens(user: &RosterUser, request: &Value) -> bool {
    opens_policy_key(&user.enc_sk, request)
}

/// Whether `secret_key` is of a member who can open the key of `policy`.
pub(crate) fn opens_policy_key(secret_key: &[u8], policy: &Value) -> bool {
    let envelopes: Vec<_> = policy["memberEnvelopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|envelope| {
            let text = |field: &str| envelope[field].as_str().unwrap().to_owned();
            PrincipalMemberEnvelope {
                user_id: text("userId"),
                user_device_state_hash: text("userDeviceStateHash"),
                user_key_epoch: envelope["userKeyEpoch"].as_u64().unwrap(),
                member_key_fingerprint: text("memberKeyFingerprint"),
                kem_cipher_text: text("kemCipherText"),
                wrapped_key: text("wrappedKey"),
            }
        })
        .collect();
    let public_key = policy["state"]["encapsulationPublicKey"].as_str().unwrap();
    unwrap_principal_secret_with_key(&envelopes, secret_key, public_key).is_ok()
}

/// Whether `err` says that Dave's keys are not the ones that the policy names.
pub(crate) fn refuses_dave(err: &SyncError) -> bool {
    let another = matches!(err, SyncError::Keying(refusal) if matches!(
        refusal.kind,
        KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));
    another && err.to_string().contains(DAVE)
}
