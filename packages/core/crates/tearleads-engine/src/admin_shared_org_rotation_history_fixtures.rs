//! The signed histories of a shared organization, and the pages they are read in.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, RngPort};
use tearleads_core::hash::sha256_bytes;

use crate::admin::policy_mutations_grants::{
    OrgDirectorySuccessorInput, build_organization_directory_successor_policy,
};
use crate::admin::policy_mutations_ops::{
    GroupPolicyUpdateContext, InitialGroupPolicyInput, InitialOrgPolicyInput,
    build_initial_group_policy, build_initial_organization_policy, build_rotate_group_key_policy,
};
use crate::admin::policy_types::{
    OrganizationAuthorityDescriptor, PrincipalHeadRef, PrincipalSigner, SignedPrincipalPolicyOutput,
};
use crate::admin_personal_org_rotation_fixtures::stored_policy;
use crate::admin_policy_tests::snapshot_from_output;
use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, MEMBER_GRP, NOW_ISO, ORG_ID, RosterUser, add_member, init_group,
};
use crate::admin_shared_org_rotation_fixtures::SharedOrg;
use crate::test_support::TestRng;

/// The API sends this many earlier states in one answer.
pub(crate) const STATES_PER_PAGE: usize = 32;

/// [`TestRng`] repeats itself before it has made the keys of 66 users.
pub(crate) struct ManyRng(pub(crate) u64);

impl RngPort for ManyRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for chunk in dest.chunks_mut(32) {
            self.0 += 1;
            chunk.copy_from_slice(&sha256_bytes(&self.0.to_be_bytes())[..chunk.len()]);
        }
        Ok(())
    }
}

/// What the next signed state of an organization builds on.
pub(crate) struct NewestStates {
    pub(crate) admins: PrincipalHeadRef,
    pub(crate) members: SignedPrincipalPolicyOutput,
    pub(crate) organization: SignedPrincipalPolicyOutput,
    /// Groups other than `Admins` and `Members`.
    pub(crate) others: Vec<PrincipalHeadRef>,
}

/// Cuts a whole history to the page that `query` asks for, as the API does.
pub(crate) fn one_page(mut history: Value, query: &str) -> Value {
    let after: usize = query
        .split('&')
        .find_map(|part| part.strip_prefix("afterVersion="))
        .map_or(0, |version| version.parse().unwrap());
    let mut earlier = history["previousStates"].as_array().unwrap()[after..].to_vec();
    let next = (earlier.len() > STATES_PER_PAGE).then_some(after + STATES_PER_PAGE);
    earlier.truncate(STATES_PER_PAGE);
    history["previousStates"] = Value::Array(earlier);
    history["historyPage"] = json!({ "afterVersion": after, "nextAfterVersion": next });
    history
}

impl SharedOrg {
    /// Alice's device gives `Members` a new key `times` times, for the keys that
    /// the members had at the start. The organization gets a new state each time.
    pub(crate) fn renew_members_key(
        &mut self,
        rng: &mut ManyRng,
        members: &[&RosterUser],
        times: usize,
    ) {
        let device_id = self.alice.device_signer_id();
        let mut projection = vec![
            self.alice.projection("admin"),
            self.bob.projection("member"),
        ];
        projection.extend(members.iter().map(|user| user.projection("member")));
        let mut targets = vec![self.alice.target(), self.bob.target()];
        targets.extend(members.iter().map(|user| user.target()));
        for _ in 0..times {
            let current = snapshot_from_output(&self.newest.members, projection.clone(), vec![]);
            let context = GroupPolicyUpdateContext {
                current: &current,
                external_authority: None,
                signed_at: NOW_ISO,
                container_mutations: None,
            };
            let founder = device_signer(&self.alice, &device_id);
            let group = build_rotate_group_key_policy(rng, &founder, &context, &targets).unwrap();
            let states = self.http.policies.get_mut(MEMBER_GRP).unwrap();
            states.push(stored_policy(&group));
            let heads = vec![self.newest.admins.clone(), group.head.clone()];
            self.newest.members = group;
            self.sign_organization(rng, heads);
        }
    }

    /// Alice adds the group whose first state is `founded`.
    pub(crate) fn add_group(&mut self, rng: &mut TestRng, founded: &SignedPrincipalPolicyOutput) {
        let id = founded.head.principal_id.clone();
        let _ = self.http.policies.insert(id, vec![stored_policy(founded)]);
        self.newest.others.push(founded.head.clone());
        let mut heads = vec![self.newest.admins.clone(), self.newest.members.head.clone()];
        heads.extend(self.newest.others.iter().cloned());
        self.sign_organization(rng, heads);
    }

    /// Alice's device signs that the organization has the groups `group_heads`.
    pub(crate) fn sign_organization<R: RngPort>(
        &mut self,
        rng: &mut R,
        group_heads: Vec<PrincipalHeadRef>,
    ) {
        let admins = [&self.alice, &self.bob];
        let admin_projection = admins.map(|user| user.projection("admin"));
        let current = &self.newest.organization;
        let next = build_organization_directory_successor_policy(
            rng,
            &device_signer(&self.alice, &self.alice.device_signer_id()),
            &OrgDirectorySuccessorInput {
                current: &snapshot_from_output(current, admin_projection.to_vec(), vec![]),
                next_descriptor: &OrganizationAuthorityDescriptor {
                    organization_id: ORG_ID.to_owned(),
                    admin_group_id: ADMIN_GRP.to_owned(),
                    member_group_id: MEMBER_GRP.to_owned(),
                    group_heads,
                },
                admin_projection: &admin_projection,
                admin_targets: &admins.map(RosterUser::target),
                signer_encryption_secret_key: Some(&self.alice.enc_sk),
                signed_at: NOW_ISO,
            },
        )
        .unwrap();
        let states = self.http.policies.get_mut(ORG_ID).unwrap();
        states.push(stored_policy(&next));
        self.newest.organization = next;
    }
}

fn device_signer<'a>(user: &'a RosterUser, device_id: &'a str) -> PrincipalSigner<'a> {
    PrincipalSigner {
        device_id,
        signing_public_key: &user.device_sig_pk,
        signing_secret_key: &user.device_sig_sk,
        ..user.root_signer()
    }
}

/// Alice founds the `Members` group and adds `added`. Every addition is a state
/// with a wrap for everyone, so a large group starts with its members instead.
pub(crate) fn member_states(
    rng: &mut TestRng,
    alice: &RosterUser,
    added: &[&RosterUser],
) -> Vec<SignedPrincipalPolicyOutput> {
    let founder = alice.root_signer();
    if added.len() > 8 {
        let mut projection = vec![alice.projection("admin")];
        projection.extend(added.iter().map(|user| user.projection("member")));
        let mut targets = vec![alice.target()];
        targets.extend(added.iter().map(|user| user.target()));
        let input = InitialGroupPolicyInput {
            group_id: MEMBER_GRP,
            payload_ciphertext: "grp-ct",
            initial_projection: &projection,
            initial_member_targets: &targets,
            initial_grants: &[],
            external_authority: None,
            signed_at: NOW_ISO,
        };
        return vec![build_initial_group_policy(rng, &founder, &input).unwrap()];
    }
    let mut roster: Vec<(&RosterUser, &str)> = vec![(alice, "admin")];
    let mut states = vec![init_group(rng, &founder, MEMBER_GRP, alice)];
    for user in added {
        let previous = states.last().unwrap();
        let member = (*user, "member");
        let next = add_member(rng, &founder, previous, &roster, member, &alice.enc_sk);
        states.push(next);
        roster.push(member);
    }
    states
}

/// The organization as Alice founded it, and after she made Bob an admin.
pub(crate) fn organization_states(
    rng: &mut TestRng,
    alice: &RosterUser,
    bob: &RosterUser,
    first_heads: [&PrincipalHeadRef; 2],
    heads: &[PrincipalHeadRef],
) -> [SignedPrincipalPolicyOutput; 2] {
    let founded = build_initial_organization_policy(
        rng,
        &alice.root_signer(),
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: ADMIN_GRP,
            member_group_id: MEMBER_GRP,
            group_heads: &first_heads.map(Clone::clone),
            founder_projection: &alice.projection("admin"),
            founder_target: &alice.target(),
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    let next = build_organization_directory_successor_policy(
        rng,
        &alice.root_signer(),
        &OrgDirectorySuccessorInput {
            current: &snapshot_from_output(&founded, vec![alice.projection("admin")], vec![]),
            next_descriptor: &OrganizationAuthorityDescriptor {
                organization_id: ORG_ID.to_owned(),
                admin_group_id: ADMIN_GRP.to_owned(),
                member_group_id: MEMBER_GRP.to_owned(),
                group_heads: heads.to_vec(),
            },
            admin_projection: &[alice.projection("admin"), bob.projection("admin")],
            admin_targets: &[alice.target(), bob.target()],
            signer_encryption_secret_key: Some(&alice.enc_sk),
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    [founded, next]
}
