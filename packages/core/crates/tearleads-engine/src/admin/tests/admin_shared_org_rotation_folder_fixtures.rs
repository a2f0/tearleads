//! Folders of a shared organization that are shared with its groups.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use super::admin_personal_org_rotation_fixtures::stored_policy;
use super::admin_policy_tests::snapshot_from_output;
use super::admin_roster_vouching_fixtures::{
    ALICE, CAROL, MEMBER_GRP, NOW_ISO, ORG_ID, RosterUser,
};
use super::admin_shared_org_rotation_carol_fixtures::add_a_tablet;
use super::admin_shared_org_rotation_fixtures::{ADMIN_GRP, Failure, Member, SharedOrg};
use crate::admin::policy_mutations_grants::build_set_group_container_grant_policy;
use crate::admin::policy_mutations_ops::{
    GroupPolicyUpdateContext, InitialGroupPolicyInput, build_initial_group_policy,
};
use crate::admin::policy_types::{PrincipalGrantEntry, SignedPrincipalPolicyOutput};
use crate::auth::tests::auth_device_enrollment_tests::StatefulDeviceChainHttp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::hex_lower;
use crate::sync::mutations::carried_rekeys::ancestor_projection;
use crate::sync::mutations::{
    ChildContainerCreateInput, ContainerMutationAuthor, ContainerRotationPlanInput,
    ContainerShareRecipient, GroupPrincipalPolicyRef, UserEncryptionTarget,
    build_child_container_create_plan, build_container_rekey_plan,
};
use crate::sync::recipient_checkpoints::{RecipientCheckpoints, extract_member_identities};
use crate::sync::tests::sync_container_query_helpers::share_container_to;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, make_root_plan};
use crate::sync::tests::sync_folder_deletion_helpers::sign_deletion;
use crate::test_support::TestRng;

pub(crate) const EDITORS_GRP: &str = "66666666-6666-4666-8666-666666666666";
/// The server answers in the order of these ids.
pub(crate) const OTHER_FOLDER: &str = "77777777-7777-4777-8777-777777777771";
pub(crate) const FOLDER: &str = "77777777-7777-4777-8777-777777777772";
const PARENTS: [&str; 2] = [
    "88888888-8888-4888-8888-888888888881",
    "88888888-8888-4888-8888-888888888882",
];

/// Where `Editors` may write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EditorsMayWrite {
    InTheFolder,
    /// In the folder above, and through it in the folder.
    InItsParent,
}

/// Alice, Bob and Carol, who is in `Members` and `Editors`. Alice makes folders
/// that `Members` may read.
pub(crate) struct OrgWithFolders {
    pub(crate) org: SharedOrg,
    carol: RosterUser,
    carols_devices: StatefulDeviceChainHttp,
    /// The device on which she changes folders.
    carols_signer: UserActor,
    editors: GroupPrincipalPolicyRef,
    members: GroupPrincipalPolicyRef,
    grants: Vec<PrincipalGrantEntry>,
    rng: SplitMixRng,
}

pub(crate) fn actor(user: &RosterUser) -> UserActor {
    UserActor {
        author: ContainerMutationAuthor {
            organization_id: ORG_ID.to_owned(),
            signer_user_id: user.user_id.to_owned(),
            signer_device_id: user.device_signer_id(),
            signer_public_key: user.device_sig_pk.clone(),
            signer_secret_key: Zeroizing::new(user.device_sig_sk.clone()),
        },
        target: UserEncryptionTarget {
            user_id: user.user_id.to_owned(),
            user_device_state_hash: user.chain_state_hash.clone(),
            user_key_epoch: 1,
            public_key: user.enc_pk.clone(),
            key_fingerprint: hex_lower(&sha256_bytes(&user.enc_pk)),
        },
        kem_sk: Zeroizing::new(user.enc_sk.clone()),
    }
}

fn group_ref(
    state: &SignedPrincipalPolicyOutput,
    members: &[&RosterUser],
) -> GroupPrincipalPolicyRef {
    let head = &state.head;
    let public_key = &state.request_json["state"]["encapsulationPublicKey"];
    GroupPrincipalPolicyRef {
        principal_id: head.principal_id.clone(),
        version: head.version,
        key_epoch: head.key_epoch,
        state_hash: head.state_hash.clone(),
        key_fingerprint: head.key_fingerprint.clone(),
        encapsulation_public_key_b64: public_key.as_str().unwrap().to_owned(),
        member_user_ids: members.iter().map(|user| user.user_id.to_owned()).collect(),
        member_identities: extract_member_identities(state.request_json.get("projection")),
        historical_heads: Vec::new(),
    }
}

impl OrgWithFolders {
    pub(crate) fn create(rng: &mut TestRng) -> Self {
        let (carol, device) = RosterUser::create_with_device(rng, CAROL);
        let member = Member {
            user: &carol,
            pin: Some(IdentityPinProvenance::Link),
        };
        let mut org = SharedOrg::create(rng, &[member]);
        // Carol is the only member of `Editors` so renewing Alice's key leaves
        // `Editors` at epoch 1, matching the folders in memory (which
        // `SharedOrgHttp` does not rewrite).
        let founded = build_initial_group_policy(
            rng,
            &carol.root_signer(),
            &InitialGroupPolicyInput {
                group_id: EDITORS_GRP,
                payload_ciphertext: "grp-ct",
                initial_projection: &[carol.projection("admin")],
                initial_member_targets: &[carol.target()],
                initial_grants: &[],
                external_authority: None,
                signed_at: NOW_ISO,
            },
        )
        .unwrap();
        let editors = group_ref(&founded, &[&carol]);
        let members = group_ref(&org.newest.members, &[&org.alice, &org.bob, &carol]);
        org.add_group(rng, &founded);
        Self {
            org,
            carols_devices: device.chain,
            carols_signer: actor(&carol),
            carol,
            editors,
            members,
            grants: Vec::new(),
            rng: SplitMixRng(17),
        }
    }

    /// Puts a folder of Alice's on the server. `Editors` and Bob may write to it,
    /// and Alice was the last who changed it.
    pub(crate) fn add_folder(&mut self, rng: &mut TestRng, id: &str, editors: EditorsMayWrite) {
        let editors_group = self.editors.clone();
        let folder = self.make_folder(rng, id, &editors_group, editors, false);
        self.publish(rng, id, folder);
    }

    /// The same, but Carol was the last who changed the folder.
    pub(crate) fn add_folder_that_carol_changed(
        &mut self,
        rng: &mut TestRng,
        id: &str,
        editors: EditorsMayWrite,
    ) {
        let editors_group = self.editors.clone();
        let folder = self.make_folder(rng, id, &editors_group, editors, true);
        self.publish(rng, id, folder);
    }

    /// A folder that Carol changed as if she were in `Admins`. `Editors` has
    /// nothing to do with it.
    pub(crate) fn add_folder_with_a_forged_change(&mut self, rng: &mut TestRng, id: &str) {
        let mut forged = self.editors.clone();
        let admins = self.org.newest.admins.clone();
        forged.principal_id = admins.principal_id;
        forged.version = admins.version;
        forged.key_epoch = admins.key_epoch;
        forged.state_hash = admins.state_hash;
        forged.key_fingerprint = admins.key_fingerprint;
        let (state, ..) = self.org.http.policies[ADMIN_GRP].last().unwrap();
        let public_key = state["encapsulationPublicKey"].as_str().unwrap();
        forged.encapsulation_public_key_b64 = public_key.to_owned();
        let folder = self.make_folder(rng, id, &forged, EditorsMayWrite::InItsParent, true);
        self.publish(rng, id, folder);
    }

    /// Like [`Self::add_folder_that_carol_changed`], but her change carries the
    /// signature of another one.
    pub(crate) fn add_folder_with_a_broken_signature(
        &mut self,
        rng: &mut TestRng,
        id: &str,
        editors: EditorsMayWrite,
    ) {
        let editors_group = self.editors.clone();
        let mut folder = self.make_folder(rng, id, &editors_group, editors, true);
        let other = folder["path"][0]["event"]["event"]["signature"].clone();
        folder["path"][1]["event"]["event"]["signature"] = other;
        self.publish(rng, id, folder);
    }

    /// The server does not show `Editors`, which is no incident by itself.
    pub(crate) fn hide_editors(&mut self) {
        let path = format!("/principals/group/{EDITORS_GRP}/policy");
        self.org.http.fail(&path, Failure::Status(403), usize::MAX);
    }

    /// Carol adds a tablet and changes folders on it from now on. The server shows her
    /// devices from before that once.
    pub(crate) fn carol_adds_a_tablet(&mut self, rng: &mut TestRng) {
        let ([before, after], tablet) = add_a_tablet(rng, &self.carol, &mut self.carols_devices);
        self.org.http.replace_devices(CAROL, &before, &after);
        self.carols_signer = tablet;
    }

    /// Creates a folder granted to `Members` and to Carol as admin, then records a
    /// `container.delete` proof signed by `self.carols_signer`. Returns Carol's current
    /// device-chain head hash.
    pub(crate) fn add_folder_deleted_by_carol(&mut self, rng: &mut TestRng, id: &str) -> String {
        let editors_group = self.editors.clone();
        let folder = self.make_folder(rng, id, &editors_group, EditorsMayWrite::InTheFolder, false);
        let alice = actor(&self.org.alice);
        let carol_admin = ContainerShareRecipient::User {
            target: &self.carols_signer.target,
            access_level: "admin",
        };
        let (folder, _) = share_container_to(&mut self.rng, &folder, &alice, &carol_admin, NOW_ISO);
        let proof = sign_deletion(&mut self.rng, &folder, &self.carols_signer.author);
        self.publish(rng, id, folder);
        self.org.http.folders.retain(|f| f["containerId"] != id);
        self.org.http.deletions.push(proof);
        self.carols_devices.head.as_ref().unwrap()["stateHash"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    /// The folder above the first one is shared with Alice by name, and has the first one in
    /// it. Returns its id.
    pub(crate) fn share_the_parent_with_alice(&mut self) -> &'static str {
        let parent = ancestor_projection(&self.org.http.folders[0], 0).unwrap();
        self.org.http.folders.push(parent);
        self.org.list_folder(PARENTS[0], 0, &[ALICE]);
        PARENTS[0]
    }

    fn make_folder(
        &mut self,
        rng: &mut TestRng,
        id: &str,
        writers: &GroupPrincipalPolicyRef,
        editors: EditorsMayWrite,
        carol_changes_it: bool,
    ) -> Value {
        let (alice, bob) = (actor(&self.org.alice), actor(&self.org.bob));
        let root = make_root_plan(rng, ORG_ID, PARENTS[self.grants.len()], &alice);
        let for_bob = ContainerShareRecipient::User {
            target: &bob.target,
            access_level: "admin",
        };
        let (mut parent, _) = share_container_to(
            &mut self.rng,
            &root.writer_projection,
            &alice,
            &for_bob,
            NOW_ISO,
        );
        let mut grants = vec![(&self.members, "read")];
        if editors == EditorsMayWrite::InItsParent {
            let for_writers = ContainerShareRecipient::Group {
                policy: writers,
                access_level: "write",
            };
            parent = share_container_to(&mut self.rng, &parent, &alice, &for_writers, NOW_ISO).0;
        } else {
            grants.push((writers, "write"));
        }
        let groups = StringMap::from([
            (writers.principal_id.clone(), writers.clone()),
            (MEMBER_GRP.to_owned(), self.members.clone()),
        ]);
        let child = build_child_container_create_plan(
            &PureRustBulkCrypto,
            &mut self.rng,
            &ChildContainerCreateInput {
                container_id: Some(id),
                metadata_document_id: Some(&format!("meta-{id}")),
                system_slot: None,
                parent_projection: &parent,
                initial_group_grants: &grants,
                author: &alice.author,
                caller_keys: &alice.caller_keys(),
                group_policies: &groups,
                known_keks: &StringMap::new(),
                signed_at: NOW_ISO,
                checkpoints: &RecipientCheckpoints::none(),
            },
        )
        .unwrap();
        if !carol_changes_it {
            return child.writer_projection;
        }
        let carol = &self.carols_signer;
        // Given to her directly, so that nobody here needs the secret key of the group.
        let known_keks = StringMap::from([
            (root.container_key_epoch_id, root.container_kek),
            (child.container_key_epoch_id, child.container_kek),
        ]);
        build_container_rekey_plan(
            &PureRustBulkCrypto,
            &mut self.rng,
            &ContainerRotationPlanInput {
                projection: &child.writer_projection,
                keyring_entries_override: None,
                author: &carol.author,
                caller_keys: &carol.caller_keys(),
                user_targets: &StringMap::new(),
                group_policies: &groups,
                known_keks: &known_keks,
                signed_at: NOW_ISO,
                checkpoints: &RecipientCheckpoints::none(),
            },
        )
        .unwrap()
        .writer_projection
    }

    /// Shows `folder`, and grants it to `Members` in their signed policy too.
    fn publish(&mut self, rng: &mut TestRng, id: &str, folder: Value) {
        let org = &mut self.org;
        org.http.folders.push(folder);
        let projection = vec![
            org.alice.projection("admin"),
            org.bob.projection("member"),
            self.carol.projection("member"),
        ];
        let current = snapshot_from_output(&org.newest.members, projection, self.grants.clone());
        let context = GroupPolicyUpdateContext {
            current: &current,
            external_authority: None,
            signed_at: NOW_ISO,
            container_mutations: None,
        };
        let founder = org.alice.root_signer();
        let next =
            build_set_group_container_grant_policy(rng, &founder, &context, id, "read").unwrap();
        let states = org.http.policies.get_mut(MEMBER_GRP).unwrap();
        states.push(stored_policy(&next));
        org.newest.members = next;
        let heads = vec![
            org.newest.admins.clone(),
            org.newest.members.head.clone(),
            org.newest.others[0].clone(),
        ];
        org.sign_organization(rng, heads);
        self.grants.push(PrincipalGrantEntry {
            container_id: id.to_owned(),
            access_level: "read".to_owned(),
        });
    }
}
