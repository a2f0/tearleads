#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError, RngPort,
};
use tearleads_client::repos::device_enrollments::get_user_device_enrollment;
use tearleads_client::repos::identity_pins::{IdentityPinProvenance, TrustedUserIdentityPin};
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;

use super::admin_policy_history_tests::{chain_entry, wire_state};
use super::admin_policy_tests::snapshot_from_output;
use crate::admin::http::AdminHttpClient;
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, InitialGroupPolicyInput,
    build_add_group_member_policy, build_initial_group_policy,
};
use crate::admin::policy_types::{
    MemberEncryptionTarget, PrincipalProjectionEntry, PrincipalSigner, SignedPrincipalPolicyOutput,
};
use crate::admin::roster_vouching::{
    RosterRecipientAdmission, VerifyRosterRecipientInput, verify_roster_vouched_recipient,
};
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, RootKeyMaterial, decode_enrollment_keys,
};
use crate::auth::device_management::{
    DeviceMutationActor, RotateUserDeviceKeyEpochInput, rotate_user_device_key_epoch,
};
use crate::auth::tests::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::hex_lower;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::test_signed_root_identity_json;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) const ORIGIN: &str = "https://api.tearleads.test";
pub(crate) const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
pub(crate) const ADMIN_GRP: &str = "22222222-2222-4222-8222-222222222222";
pub(crate) const MEMBER_GRP: &str = "33333333-3333-4333-8333-333333333333";
pub(crate) const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
pub(crate) const CAROL: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
pub(crate) const DAVE: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
pub(crate) const EVE: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
pub(crate) const NOW_ISO: &str = "2026-04-02T12:00:00.000Z";

pub(crate) struct RosterUser {
    pub(crate) user_id: &'static str,
    pub(crate) root: RootKeyMaterial,
    pub(crate) device_id: String,
    pub(crate) device_sig_pk: Vec<u8>,
    pub(crate) device_sig_sk: Vec<u8>,
    pub(crate) chain_state_hash: String,
    pub(crate) key_epoch: u32,
    pub(crate) enc_pk: Vec<u8>,
    pub(crate) enc_sk: Vec<u8>,
    pub(crate) bundle_fp: String,
    pub(crate) device_links: Vec<Value>,
    pub(crate) device_head: Value,
    pub(crate) device_key_envelopes: Value,
    pub(crate) sealed_keyring: Value,
}

/// The database and the server's chain behind a [`RosterUser`]'s device.
pub(crate) struct RosterDevice {
    pub(crate) _dir: TempTestDir,
    pub(crate) db: NativeSqliteConnection,
    pub(crate) chain: StatefulDeviceChainHttp,
}

pub(crate) fn authed_session(user_id: &str, token: &str, issued_at_ms: u64) -> SessionContext {
    SessionContext {
        user_id: user_id.to_owned(),
        token: token.to_owned(),
        issued_at_ms,
        login_ws_ticket: None,
    }
}

pub(crate) fn authed_chain_client<'a>(
    http: &'a mut StatefulDeviceChainHttp,
    clock: &'a FixedClock,
    user_id: &str,
) -> SyncHttpClient<'a, StatefulDeviceChainHttp, FixedClock> {
    let mut client = SyncHttpClient::new(ORIGIN, http, clock).unwrap();
    client
        .set_session(authed_session(user_id, "tok", clock.0))
        .unwrap();
    client
}

impl RosterUser {
    pub(crate) fn create(rng: &mut TestRng, user_id: &'static str) -> Self {
        Self::create_with_device(rng, user_id).0
    }

    pub(crate) fn create_with_device<R: RngPort>(
        rng: &mut R,
        user_id: &'static str,
    ) -> (Self, RosterDevice) {
        Self::enroll(rng, user_id, None, 1)
    }

    /// A user whose devices have changed their encryption key since the first one.
    pub(crate) fn create_at_key_epoch(
        rng: &mut TestRng,
        user_id: &'static str,
        key_epoch: u32,
    ) -> Self {
        Self::enroll(rng, user_id, None, key_epoch).0
    }

    pub(crate) fn with_another_list(&self, rng: &mut TestRng) -> Self {
        Self::enroll(rng, self.user_id, Some(self.root.clone()), 1).0
    }

    fn enroll<R: RngPort>(
        rng: &mut R,
        user_id: &'static str,
        root: Option<RootKeyMaterial>,
        key_epoch: u32,
    ) -> (Self, RosterDevice) {
        let root = root.unwrap_or_else(|| gen_root_keys(rng));
        let dir = TempTestDir::new("roster-user");
        let mut db = open_chacha_db(&dir, "roster.db", 0x11);
        let mut chain_http = StatefulDeviceChainHttp::new();
        let clock = FixedClock(1_775_000_000_000);
        let DeviceEnrollmentOutcome::Enrolled {
            enrollment,
            mut chain_state_hash,
            mut key_epoch_secrets,
            ..
        } = chain_http.seed_genesis_for_db(
            &mut db,
            ORIGIN,
            rng,
            &EnrollUserDeviceInput {
                user_id,
                root_keys: &root,
                label: Some("dev"),
                descriptor: None,
                now_iso: NOW_ISO,
            },
        )
        else {
            panic!("expected enrolled outcome");
        };
        let mut client = authed_chain_client(&mut chain_http, &clock, user_id);
        let keys = decode_enrollment_keys(&enrollment).unwrap();
        for _ in 1..key_epoch {
            let rotated = rotate_user_device_key_epoch(
                &mut db,
                &mut client,
                &PureRustBulkCrypto,
                rng,
                &RotateUserDeviceKeyEpochInput {
                    user_id,
                    root_signing_public_key: &root.signing_public_key,
                    root_recovery_public_key: &root.recovery_public_key,
                    actor: DeviceMutationActor::Root(&root),
                    now_iso: NOW_ISO,
                },
            )
            .unwrap();
            chain_state_hash = rotated.state_hash;
            key_epoch_secrets = rotated.key_epoch_secrets;
        }
        let pair = derive_user_encryption_key_pair(key_epoch_secrets.last().unwrap()).unwrap();
        let bundle_fp = user_identity_bundle_fingerprint(
            ORIGIN,
            user_id,
            &root.signing_public_key,
            &root.recovery_public_key,
        );
        (
            Self {
                user_id,
                root,
                device_id: keys.device_id,
                device_sig_pk: keys.signing_public_key,
                device_sig_sk: keys.signing_secret_key.to_vec(),
                chain_state_hash,
                key_epoch,
                enc_pk: pair.public_key,
                enc_sk: pair.secret_key.to_vec(),
                bundle_fp,
                device_links: chain_http.links.clone(),
                device_head: chain_http.head.clone().unwrap(),
                device_key_envelopes: chain_http.key_envelopes.clone(),
                sealed_keyring: chain_http.sealed_keyring.clone(),
            },
            RosterDevice {
                _dir: dir,
                db,
                chain: chain_http,
            },
        )
    }

    /// Gives the user a new key, as a removed device does.
    pub(crate) fn renew_key<R: RngPort>(&mut self, rng: &mut R, device: &mut RosterDevice) {
        let clock = FixedClock(1_775_000_000_000);
        let row = get_user_device_enrollment(&mut device.db, ORIGIN, self.user_id).unwrap();
        let keys = decode_enrollment_keys(&row.unwrap()).unwrap();
        let mut client = authed_chain_client(&mut device.chain, &clock, self.user_id);
        let _ = rotate_user_device_key_epoch(
            &mut device.db,
            &mut client,
            &PureRustBulkCrypto,
            rng,
            &RotateUserDeviceKeyEpochInput {
                user_id: self.user_id,
                root_signing_public_key: &self.root.signing_public_key,
                root_recovery_public_key: &self.root.recovery_public_key,
                actor: DeviceMutationActor::device(&keys, None),
                now_iso: NOW_ISO,
            },
        )
        .unwrap();
        self.device_links.clone_from(&device.chain.links);
        self.device_head = device.chain.head.clone().unwrap();
        self.device_key_envelopes
            .clone_from(&device.chain.key_envelopes);
        self.sealed_keyring.clone_from(&device.chain.sealed_keyring);
    }

    pub(crate) fn root_signer(&self) -> PrincipalSigner<'_> {
        PrincipalSigner {
            user_id: self.user_id,
            device_id: "root",
            signing_public_key: &self.root.signing_public_key,
            signing_secret_key: &self.root.signing_secret_key,
            checkpoints: RecipientCheckpoints::none(),
        }
    }

    pub(crate) fn device_signer_id(&self) -> String {
        device_signer_name(&self.device_id, &self.chain_state_hash).unwrap()
    }

    pub(crate) fn projection(&self, role: &str) -> PrincipalProjectionEntry {
        PrincipalProjectionEntry {
            user_id: self.user_id.to_owned(),
            role: role.to_owned(),
            identity_bundle_fingerprint: self.bundle_fp.clone(),
        }
    }

    pub(crate) fn target(&self) -> MemberEncryptionTarget {
        MemberEncryptionTarget {
            user_id: self.user_id.to_owned(),
            user_device_state_hash: self.chain_state_hash.clone(),
            user_key_epoch: u64::from(self.key_epoch),
            public_key: self.enc_pk.clone(),
        }
    }

    pub(crate) fn root_key_strings(&self) -> (String, String, String, String) {
        (
            encode_canonical_base64(&self.root.signing_public_key),
            hex_lower(&sha256_bytes(&self.root.signing_public_key)),
            encode_canonical_base64(&self.root.recovery_public_key),
            hex_lower(&sha256_bytes(&self.root.recovery_public_key)),
        )
    }

    pub(crate) fn identity_response(&self) -> Value {
        test_signed_root_identity_json(ORIGIN, self.user_id, &self.root)
    }

    pub(crate) fn pin(&self, provenance: IdentityPinProvenance) -> TrustedUserIdentityPin {
        let (sp, sf, ep, ef) = self.root_key_strings();
        TrustedUserIdentityPin {
            identity_trust_domain: ORIGIN.to_owned(),
            user_id: self.user_id.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: sp,
            signing_key_fingerprint: sf,
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: ep,
            encapsulation_key_fingerprint: ef,
            first_seen_at: NOW_ISO.to_owned(),
            provenance,
        }
    }
}

/// As many previous states as the API puts into one answer.
const HISTORY_PAGE: usize = 32;

#[derive(Default)]
pub(crate) struct MockRosterHttp {
    pub(crate) identities: BTreeMap<String, Value>,
    pub(crate) device_states: BTreeMap<String, Value>,
    /// Device lists that are shown once, before the ones in `device_states`.
    pub(crate) shown_first: BTreeMap<String, Value>,
    pub(crate) policies: BTreeMap<String, Value>,
    /// Every state that was current once, by its path and hash.
    pub(crate) pinned_policies: BTreeMap<(String, String), Value>,
    pub(crate) member_envelopes: BTreeMap<String, Value>,
    pub(crate) requests: Vec<String>,
}

impl MockRosterHttp {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn register_user(&mut self, user: &RosterUser) {
        let uid = user.user_id.to_owned();
        let _ = self
            .identities
            .insert(uid.clone(), user.identity_response());
        let dev = json!({ "head": user.device_head, "links": user.device_links });
        let _ = self.device_states.insert(uid, dev);
    }

    pub(crate) fn register_policy(
        &mut self,
        principal_type: &str,
        principal_id: &str,
        states: &[&SignedPrincipalPolicyOutput],
    ) {
        let envelopes_json = |st: &SignedPrincipalPolicyOutput| {
            json!({
                "principalType": principal_type, "principalId": principal_id,
                "epoch": st.head.key_epoch, "stateHash": st.head.state_hash,
                "envelopes": st.request_json["memberEnvelopes"],
            })
        };
        let latest = states.last().unwrap();
        let prev_entries: Vec<Value> = states[..states.len() - 1]
            .iter()
            .map(|s| chain_entry(s))
            .collect();
        let page = json!({
            "principalType": principal_type, "principalId": principal_id,
            "currentState": wire_state(latest),
            "currentProjection": latest.request_json["projection"],
            "currentGrants": latest.request_json["grants"],
            "currentPayload": latest.request_json["encryptedPayload"],
            "currentMemberEnvelopes": envelopes_json(latest),
            "previousStates": prev_entries,
        });
        let path = format!("/principals/{principal_type}/{principal_id}/policy");
        let _ = self
            .pinned_policies
            .insert((path.clone(), latest.head.state_hash.clone()), page.clone());
        let _ = self.policies.insert(path, page);
        for st in states {
            let key = format!(
                "/principals/{principal_type}/{principal_id}/policy/member-envelopes?stateHash={}",
                st.head.state_hash
            );
            let _ = self.member_envelopes.insert(key, envelopes_json(st));
        }
    }

    /// Cuts a policy's history as the API does.
    fn policy_page(&self, path: &str, query: &str, current: &Value) -> HttpResponse {
        let asked = |name: &str| {
            let mut pairs = query.split('&').filter_map(|pair| pair.split_once('='));
            pairs.find(|(key, _)| *key == name).map(|(_, value)| value)
        };
        let pin = asked("stateHash").map(|hash| (path.to_owned(), hash.to_owned()));
        let after = asked("afterVersion").map_or(0, |raw| raw.parse().unwrap());
        assert!(after == 0 || pin.is_some(), "a cursor needs a pinned head");
        let pinned = pin.and_then(|pin| self.pinned_policies.get(&pin));
        let mut page = pinned.unwrap_or(current).clone();
        let states = page["previousStates"].as_array().unwrap();
        let head_version = states.len() + 1;
        if after >= head_version {
            return json_resp(400, &json!({ "error": "Invalid principal history cursor" }));
        }
        let end = states.len().min(after + HISTORY_PAGE);
        let next = (end < states.len()).then_some(end);
        page["previousStates"] = Value::Array(states[after..end].to_vec());
        page["historyPage"] = json!({ "afterVersion": after, "nextAfterVersion": next });
        json_resp(200, &page)
    }
}

impl HttpPort for MockRosterHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        assert_eq!(request.method, HttpMethod::Get);
        let path = request.url.strip_prefix(ORIGIN).unwrap_or(&request.url);
        self.requests.push(path.to_owned());
        let found = |v: Option<&Value>| {
            v.map_or_else(
                || json_resp(404, &json!({ "error": "not found" })),
                |v| json_resp(200, v),
            )
        };
        if let Some(uid) = path.strip_prefix("/auth/user-identity/") {
            return Ok(found(self.identities.get(uid)));
        }
        if let Some(rest) = path.strip_prefix("/auth/device-states/") {
            let uid = rest.split('?').next().unwrap_or(rest);
            if let Some(first) = self.shown_first.remove(uid) {
                return Ok(json_resp(200, &first));
            }
            return Ok(found(self.device_states.get(uid)));
        }
        if let Some(val) = self.member_envelopes.get(path) {
            return Ok(json_resp(200, val));
        }
        let (base_path, query) = path.split_once('?').unwrap_or((path, ""));
        if let Some(current) = self.policies.get(base_path) {
            return Ok(self.policy_page(base_path, query, current));
        }
        Ok(json_resp(
            404,
            &json!({ "error": format!("unmocked {path}") }),
        ))
    }
}

pub(crate) fn init_group(
    rng: &mut TestRng,
    signer: &PrincipalSigner<'_>,
    group_id: &str,
    founder: &RosterUser,
) -> SignedPrincipalPolicyOutput {
    build_initial_group_policy(
        rng,
        signer,
        &InitialGroupPolicyInput {
            group_id,
            payload_ciphertext: "grp-ct",
            initial_projection: &[founder.projection("admin")],
            initial_member_targets: &[founder.target()],
            initial_grants: &[],
            external_authority: None,
            signed_at: NOW_ISO,
        },
    )
    .unwrap()
}

pub(crate) fn add_member(
    rng: &mut TestRng,
    signer: &PrincipalSigner<'_>,
    prev: &SignedPrincipalPolicyOutput,
    cur: &[(&RosterUser, &str)],
    added: (&RosterUser, &str),
    signer_enc_sk: &[u8],
) -> SignedPrincipalPolicyOutput {
    let proj = cur.iter().map(|(u, r)| u.projection(r)).collect();
    let targets: Vec<_> = cur.iter().map(|(u, _)| u.target()).collect();
    let snap = snapshot_from_output(prev, proj, vec![]);
    build_add_group_member_policy(
        rng,
        signer,
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &snap,
                external_authority: None,
                signed_at: NOW_ISO,
                container_mutations: None,
            },
            target_member: &added.0.projection(added.1),
            target_encryption: &added.0.target(),
            current_member_targets: &targets,
            signer_encryption_secret_key: Some(signer_enc_sk),
        },
    )
    .unwrap()
}

pub(crate) fn run_verify(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    http: &mut MockRosterHttp,
    user_id: &str,
    members_group_id: Option<&str>,
    members_state_hash: Option<&str>,
) -> Result<RosterRecipientAdmission, crate::sync::SyncError> {
    let clock = FixedClock(1_775_100_000_000);
    let mut client = AdminHttpClient::new(ORIGIN, http, &clock).unwrap();
    client
        .set_session(authed_session(ALICE, "tok-roster", clock.0))
        .unwrap();
    verify_roster_vouched_recipient(
        db,
        &mut client,
        &VerifyRosterRecipientInput {
            organization_id: ORG_ID,
            user_id,
            members_group_id,
            members_state_hash,
            signers: &[],
            operation: "test.roster_vouch",
            now_iso: NOW_ISO,
        },
    )
}
