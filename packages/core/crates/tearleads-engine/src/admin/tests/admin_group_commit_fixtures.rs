#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! The organization that every recorded group commit starts from, built from the
//! same entropy as the recording.

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, RngPort};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    save_current_principal_policy_bundle,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::admin::group_commit::{
    AuthoredGroupCommit, GroupCommitChange, GroupCommitInput, author_group_commit,
};
use crate::admin::policy_journal::AuthoredPrincipalMutation;
use crate::admin::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, MemberEncryptionTarget,
    PrincipalProjectionEntry, PrincipalSigner, build_initial_group_policy,
    build_initial_organization_policy, build_projection_member, compute_authored_policy_head,
};
use crate::sync::mutations::{CallerUnwrapKeys, ContainerMutationAuthor, UserEncryptionTarget};
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::tests::sync_container_test_helpers::UserActor;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{TempTestDir, open_chacha_db};

pub(crate) use super::admin_roster_vouching_fixtures::{
    ADMIN_GRP as ADMINS, ALICE, CAROL, MEMBER_GRP as MEMBERS, ORG_ID as ORG,
};
pub(crate) const TEAM: &str = "44444444-4444-4444-8444-444444444444";
pub(crate) const BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
pub(crate) const CONTAINER: &str = "55555555-5555-4555-8555-555555555555";
pub(crate) const OTHER_CONTAINER: &str = "0fffffff-ffff-4fff-8fff-ffffffffffff";
const TRUST_DOMAIN: &str = "https://api.example.test";
pub(crate) const SIGNED_AT: &str = "2026-04-01T12:00:00.000Z";

/// SHA-256 over `label:0`, `label:1`, ...: the entropy of one recorded step.
pub(crate) struct LabelRng {
    label: String,
    counter: u32,
    rest: Vec<u8>,
}

impl LabelRng {
    pub(crate) fn new(label: &str) -> Self {
        Self {
            label: label.to_owned(),
            counter: 0,
            rest: Vec::new(),
        }
    }
}

impl RngPort for LabelRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for slot in dest {
            if self.rest.is_empty() {
                let block = sha256_bytes(format!("{}:{}", self.label, self.counter).as_bytes());
                self.rest = block.to_vec();
                self.counter += 1;
            }
            *slot = self.rest.remove(0);
        }
        Ok(())
    }
}

pub(crate) struct User {
    pub(crate) id: &'static str,
    signing_public_key: Vec<u8>,
    signing_secret_key: Vec<u8>,
    secret_key: Vec<u8>,
    identity_bundle_fingerprint: String,
    pub(crate) target: UserEncryptionTarget,
}

impl User {
    pub(crate) fn new(user_id: &'static str, key_epoch: u32) -> Self {
        let mut identity = LabelRng::new(&format!("identity/{user_id}"));
        let (mut signing_seed, mut root_seed) = ([0_u8; 32], [0_u8; 64]);
        identity.fill_bytes(&mut signing_seed).unwrap();
        identity.fill_bytes(&mut root_seed).unwrap();
        let (signing_public_key, signing_secret_key) = ml_dsa87_keygen(&signing_seed).unwrap();
        let (root_public_key, _) = ml_kem1024_keygen(&root_seed).unwrap();
        let mut key_seed = [0_u8; 64];
        LabelRng::new(&format!("user-key/{user_id}/{key_epoch}"))
            .fill_bytes(&mut key_seed)
            .unwrap();
        let (public_key, secret_key) = ml_kem1024_keygen(&key_seed).unwrap();
        let identity = build_projection_member(
            TRUST_DOMAIN,
            user_id,
            "member",
            &signing_public_key,
            &root_public_key,
        )
        .unwrap();
        let device_state = format!("device-state/{user_id}/{key_epoch}");
        Self {
            id: user_id,
            signing_public_key,
            signing_secret_key,
            secret_key,
            identity_bundle_fingerprint: identity.identity_bundle_fingerprint,
            target: UserEncryptionTarget {
                user_id: user_id.to_owned(),
                user_device_state_hash: hex_lower(&sha256_bytes(device_state.as_bytes())),
                user_key_epoch: key_epoch,
                key_fingerprint: hex_lower(&sha256_bytes(&public_key)),
                public_key,
            },
        }
    }

    pub(crate) fn signer(&self) -> PrincipalSigner<'_> {
        PrincipalSigner {
            user_id: self.id,
            device_id: "root",
            signing_public_key: &self.signing_public_key,
            signing_secret_key: &self.signing_secret_key,
            checkpoints: RecipientCheckpoints::none(),
        }
    }

    pub(crate) fn member(&self, role: &str) -> PrincipalProjectionEntry {
        PrincipalProjectionEntry {
            user_id: self.id.to_owned(),
            role: role.to_owned(),
            identity_bundle_fingerprint: self.identity_bundle_fingerprint.clone(),
        }
    }

    pub(crate) fn member_target(&self) -> MemberEncryptionTarget {
        MemberEncryptionTarget {
            user_id: self.id.to_owned(),
            user_device_state_hash: self.target.user_device_state_hash.clone(),
            user_key_epoch: u64::from(self.target.user_key_epoch),
            public_key: self.target.public_key.clone(),
        }
    }

    /// The key that checks what this user signed.
    pub(crate) fn signer_key(&self) -> PrincipalPolicySignerKey {
        PrincipalPolicySignerKey {
            user_id: self.id.to_owned(),
            signing_key_fingerprint: hex_lower(&sha256_bytes(&self.signing_public_key)),
            signing_public_key: self.signing_public_key.clone(),
        }
    }

    pub(crate) fn caller_keys(&self) -> CallerUnwrapKeys {
        let mut keys = no_caller_keys();
        let _ = keys.user_secret_keys_by_fingerprint.insert(
            self.target.key_fingerprint.clone(),
            Zeroizing::new(self.secret_key.clone()),
        );
        keys
    }

    /// This user, signing for containers with the root key.
    pub(crate) fn actor(&self) -> UserActor {
        UserActor {
            author: ContainerMutationAuthor {
                organization_id: ORG.to_owned(),
                signer_user_id: self.id.to_owned(),
                signer_device_id: "root".to_owned(),
                signer_public_key: self.signing_public_key.clone(),
                signer_secret_key: Zeroizing::new(self.signing_secret_key.clone()),
            },
            target: self.target.clone(),
            kem_sk: Zeroizing::new(self.secret_key.clone()),
        }
    }

    pub(crate) fn addition(&self) -> GroupCommitChange {
        GroupCommitChange::AddUser {
            user_id: self.id.to_owned(),
            identity_bundle_fingerprint: self.identity_bundle_fingerprint.clone(),
        }
    }
}

pub(crate) fn no_caller_keys() -> CallerUnwrapKeys {
    CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: StringMap::new(),
        group_secret_keys_by_epoch_id: StringMap::new(),
    }
}

pub(crate) fn targets_of(users: &[&User]) -> StringMap<UserEncryptionTarget> {
    StringMap::from_pairs(
        users
            .iter()
            .map(|user| (user.id.to_owned(), user.target.clone())),
    )
}

/// An organization whose verified policies are cached, as a read of their histories
/// leaves them.
pub(crate) struct Organization {
    pub(crate) storage: NativeSqliteConnection,
    pub(crate) state_hash: String,
    /// The signed request of the first directory.
    pub(crate) first_directory: Value,
    pub(crate) alice: User,
    pub(crate) bob: User,
    pub(crate) carol: User,
    _dir: TempTestDir,
}

/// Who authors a commit, and with what, when it is not Alice with her own key.
pub(crate) struct Authoring<'a> {
    pub(crate) signer: &'a User,
    pub(crate) targets: StringMap<UserEncryptionTarget>,
    pub(crate) caller_keys: CallerUnwrapKeys,
    pub(crate) without_grant: StringSet,
}

impl Organization {
    /// Alice's organization: she is its only admin and its only member.
    ///
    /// The recording gave Members a first state that names her a plain member,
    /// which only a device that already holds the group accepts.
    pub(crate) fn new() -> Self {
        Self::founded("member")
    }

    /// Alice's organization as registration founds it: she is an admin of
    /// Members too, so that any device can verify the group from its first state.
    pub(crate) fn registered() -> Self {
        Self::founded("admin")
    }

    fn founded(role_in_members: &str) -> Self {
        let dir = TempTestDir::new("group-commit");
        let alice = User::new(ALICE, 1);
        let admin = alice.member("admin");
        let admins = build_initial_group_policy(
            &mut LabelRng::new("first/admins"),
            &alice.signer(),
            &InitialGroupPolicyInput {
                group_id: ADMINS,
                payload_ciphertext: "admins-payload",
                initial_projection: std::slice::from_ref(&admin),
                initial_member_targets: &[alice.member_target()],
                initial_grants: &[],
                external_authority: None,
                signed_at: SIGNED_AT,
            },
        )
        .unwrap();
        let members = build_initial_group_policy(
            &mut LabelRng::new("first/members"),
            &alice.signer(),
            &InitialGroupPolicyInput {
                group_id: MEMBERS,
                payload_ciphertext: "members-payload",
                initial_projection: &[alice.member(role_in_members)],
                initial_member_targets: &[alice.member_target()],
                initial_grants: &[],
                external_authority: (role_in_members != "admin").then_some(&admins.head),
                signed_at: SIGNED_AT,
            },
        )
        .unwrap();
        let organization = build_initial_organization_policy(
            &mut LabelRng::new("first/org"),
            &alice.signer(),
            &InitialOrgPolicyInput {
                organization_id: ORG,
                admin_group_id: ADMINS,
                member_group_id: MEMBERS,
                group_heads: &[members.head.clone(), admins.head.clone()],
                founder_projection: &admin,
                founder_target: &alice.member_target(),
                signed_at: SIGNED_AT,
            },
        )
        .unwrap();
        let mut org = Self {
            storage: open_chacha_db(&dir, "engine.db", 7),
            state_hash: organization.head.state_hash,
            first_directory: organization.request_json,
            alice,
            bob: User::new(BOB, 1),
            carol: User::new(CAROL, 1),
            _dir: dir,
        };
        let directory = org.first_directory.clone();
        for request in [&admins.request_json, &members.request_json, &directory] {
            org.cache(request);
        }
        org
    }

    pub(crate) fn alice_authors(&self) -> Authoring<'_> {
        Authoring {
            signer: &self.alice,
            targets: targets_of(&[&self.alice, &self.bob, &self.carol]),
            caller_keys: self.alice.caller_keys(),
            without_grant: StringSet::new(),
        }
    }

    pub(crate) fn author(
        &mut self,
        step: &str,
        group_id: &str,
        change: &GroupCommitChange,
    ) -> Result<AuthoredGroupCommit, SyncError> {
        self.author_as(step, group_id, change, Self::alice_authors)
    }

    pub(crate) fn author_as(
        &mut self,
        step: &str,
        group_id: &str,
        change: &GroupCommitChange,
        authoring: impl FnOnce(&Self) -> Authoring<'_>,
    ) -> Result<AuthoredGroupCommit, SyncError> {
        self.author_with(
            &mut LabelRng::new(&format!("commit/{step}")),
            group_id,
            change,
            authoring,
        )
    }

    pub(crate) fn author_with(
        &mut self,
        rng: &mut LabelRng,
        group_id: &str,
        change: &GroupCommitChange,
        authoring: impl FnOnce(&Self) -> Authoring<'_>,
    ) -> Result<AuthoredGroupCommit, SyncError> {
        let Authoring {
            signer,
            targets,
            caller_keys,
            without_grant,
        } = authoring(self);
        // The signer borrows the organization, whose storage is written below.
        let signer = User::new(signer.id, 1);
        let checkpoints = RecipientCheckpoints::load(&mut self.storage)?.trusting_any_identity();
        author_group_commit(
            &mut self.storage,
            rng,
            &PrincipalSigner {
                checkpoints,
                ..signer.signer()
            },
            &GroupCommitInput {
                organization_id: ORG,
                organization_state_hash: &self.state_hash,
                group_id,
                change,
                user_targets: &targets,
                caller_keys: &caller_keys,
                signed_at: SIGNED_AT,
                without_grant: &without_grant,
            },
        )
    }

    /// Makes a commit's policies current, as the server would.
    pub(crate) fn apply(&mut self, commit: &AuthoredGroupCommit) {
        let request = request_of(commit);
        for name in [
            "memberPolicy",
            "groupPolicy",
            "initialGroupPolicy",
            "organizationPolicy",
        ] {
            if let Some(policy) = request.get(name) {
                self.cache(policy);
            }
        }
        self.state_hash = compute_authored_policy_head(&request["organizationPolicy"])
            .unwrap()
            .state_hash;
    }

    /// The cached policy of a group, as the server answers a request for it.
    pub(crate) fn served_group(&mut self, group_id: &str) -> Value {
        self.served("group", group_id)
    }

    /// The same of a group or the organization.
    pub(crate) fn served(&mut self, kind: &str, id: &str) -> Value {
        let held = get_current_principal_policy_bundle(&mut self.storage, kind, id)
            .unwrap()
            .unwrap();
        let parse = |raw: &str| serde_json::from_str::<Value>(raw).unwrap();
        let state = parse(&held.current_state_json);
        json!({
            "principalType": kind,
            "principalId": id,
            "currentState": state,
            "currentPayload": parse(&held.current_payload_json),
            "currentProjection": parse(&held.current_projection_json),
            "currentGrants": parse(&held.current_grants_json),
            "currentMemberEnvelopes": {
                "principalType": kind,
                "principalId": id,
                "epoch": state["keyEpoch"],
                "stateHash": state["stateHash"],
                "envelopes": parse(&held.current_member_envelopes_json),
            },
            "previousStates": parse(&held.previous_states_json),
            "historyPage": {
                "afterVersion": 0,
                "nextAfterVersion": null,
            },
        })
    }

    pub(crate) fn cache(&mut self, request: &Value) {
        let head = compute_authored_policy_head(request).unwrap();
        let mut state = request["state"].clone();
        state["stateHash"] = json!(head.state_hash);
        let current = get_current_principal_policy_bundle(
            &mut self.storage,
            &head.principal_type,
            &head.principal_id,
        )
        .unwrap();
        let mut previous = Vec::new();
        if let Some(held) = current {
            if held.state_hash == head.state_hash {
                return;
            }
            previous = serde_json::from_str(&held.previous_states_json).unwrap();
            previous.push(json!({
                "state": serde_json::from_str::<Value>(&held.current_state_json).unwrap(),
                "projection": serde_json::from_str::<Value>(&held.current_projection_json).unwrap(),
                "grants": serde_json::from_str::<Value>(&held.current_grants_json).unwrap(),
            }));
        }
        let version = i64::try_from(head.version).unwrap();
        let bundle = PrincipalPolicyBundle {
            principal_type: head.principal_type,
            principal_id: head.principal_id,
            state_hash: head.state_hash,
            is_current: true,
            identity_bundle_format: 1,
            current_state_json: state.to_string(),
            current_payload_json: request["encryptedPayload"].to_string(),
            current_projection_json: request["projection"].to_string(),
            current_grants_json: request["grants"].to_string(),
            current_member_envelopes_json: request["memberEnvelopes"].to_string(),
            previous_states_json: Value::Array(previous).to_string(),
            updated_at: SIGNED_AT.to_owned(),
        };
        assert!(
            save_current_principal_policy_bundle(
                &mut self.storage,
                &bundle,
                version,
                None,
                None,
                &[],
            )
            .unwrap()
        );
    }
}

pub(crate) fn request_of(commit: &AuthoredGroupCommit) -> &Value {
    match &commit.mutation {
        AuthoredPrincipalMutation::Compound { request, .. }
        | AuthoredPrincipalMutation::GroupCreate { request, .. }
        | AuthoredPrincipalMutation::GroupDelete { request, .. } => request,
    }
}
