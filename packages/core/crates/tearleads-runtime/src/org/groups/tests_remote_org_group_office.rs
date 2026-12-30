//! An organization that people join and leave, with every state of the container
//! that its group names are sealed for.

use tearleads_client::ports::SqlValue;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::group_commit::{
    GroupCommitChange, GroupCommitInput, author_group_commit,
};
use tearleads_engine::admin::policy_snapshot::{load_cached_group_policy, opened_group_keys};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerRotationPlanInput, ContainerShareRecipient, GroupPrincipalPolicyRef,
    build_container_rekey_plan, build_container_share_plan,
};

use super::super::names::{cached_group, metadata_folder};
use super::super::*;
use crate::org::groups::commands_remote_org_remat_plan::speculative_share_projection;
use crate::queries::tests_query_ops::exec_sql;

const CAROL_ID: &str = "77777777-7777-4777-8777-777777777777";

pub(super) struct Person {
    pub(super) actor: LiveActor,
    /// Every key they ever held.
    keys: CallerUnwrapKeys,
    identity_bundle_fingerprint: String,
}

impl Person {
    fn new(keys: &TestKeys, user_id: &str) -> Self {
        let mut actor = live_actor(keys, ORG_ID);
        user_id.clone_into(&mut actor.author.signer_user_id);
        user_id.clone_into(&mut actor.target.user_id);
        let own = [(actor.target.key_fingerprint.clone(), actor.kem_sk.clone())];
        let (entry, _) = keys.group_member(user_id, "member");
        Self {
            actor,
            keys: CallerUnwrapKeys {
                user_secret_keys_by_fingerprint: StringMap::from(own),
                group_secret_keys_by_epoch_id: StringMap::new(),
            },
            identity_bundle_fingerprint: entry.identity_bundle_fingerprint,
        }
    }
}

/// Alice's organization, in which others come and go. Only Alice uses this device.
pub(super) struct Office {
    pub(super) groups: Groups,
    /// Another device, which has verified every policy and everybody's devices.
    elsewhere: NativeCallbackHost,
    directory_hash: String,
    /// Whether this device has verified them as well.
    pub(super) follows: bool,
    pub(super) people: [Person; 3],
}

pub(super) const ALICE: usize = 0;
pub(super) const BOB: usize = 1;
pub(super) const CAROL: usize = 2;

impl Office {
    /// With Bob and Carol in the group `joined`, and so in Members.
    pub(super) fn new(joined: &str) -> Self {
        let groups = Groups::new();
        let (elsewhere, _) = setup_sync(true);
        let carol = gen_keys(0xC1);
        let people = [
            (&groups.fx.alice, USER_ID),
            (&groups.fx.bob, BOB_ID),
            (&carol, CAROL_ID),
        ]
        .map(|(keys, user_id)| {
            keys.verify_as(&elsewhere, user_id);
            Person::new(keys, user_id)
        });
        let fx = &groups.fx;
        for policy in [&fx.admins, &fx.members.request_json, &fx.directory] {
            cache_policy(&elsewhere, policy);
        }
        let mut office = Self {
            directory_hash: head_json(&groups.fx.directory)["stateHash"]
                .as_str()
                .unwrap()
                .to_owned(),
            follows: true,
            groups,
            elsewhere,
            people,
        };
        for person in [BOB, CAROL] {
            office.add(person, joined);
        }
        office
    }

    fn id(&self, person: usize) -> String {
        self.people[person].actor.target.user_id.clone()
    }

    pub(super) fn add(&mut self, person: usize, group_id: &str) {
        let identity = &self.people[person].identity_bundle_fingerprint;
        let change = GroupCommitChange::AddUser {
            user_id: self.id(person),
            identity_bundle_fingerprint: identity.clone(),
        };
        self.change(ALICE, group_id, &change);
    }

    pub(super) fn remove(&mut self, signer: usize, person: usize, group_id: &str) {
        let user_id = self.id(person);
        if group_id == MEMBER_GRP {
            self.list_as_disabled(&user_id);
        }
        self.change(signer, group_id, &GroupCommitChange::RemoveUser { user_id });
    }

    /// The other device has read that somebody was removed from the organization.
    fn list_as_disabled(&self, user_id: &str) {
        let sql = r#"INSERT OR REPLACE INTO "organization_read_model_directory_users"
                 (organization_id, user_id, sort_order, signing_key_fingerprint,
                  encapsulation_key_fingerprint, is_personal_organization_owner,
                  created_at, status, joined_at, updated_at)
               VALUES (?1, ?2, 0, 'none', 'none', 0, ?3, 'disabled', ?3, ?3)"#;
        let bindings = [ORG_ID, user_id, NOW_ISO].map(|it| SqlValue::Text(it.to_owned()));
        exec_sql(&self.elsewhere, sql, bindings.to_vec());
    }

    /// The other device commits `change`.
    fn change(&mut self, signer: usize, group_id: &str, change: &GroupCommitChange) {
        let host = &self.elsewhere;
        let signer = &self.people[signer];
        let author = &signer.actor.author;
        let mut storage = HostStoragePort::new(host);
        let checkpoints = RecipientCheckpoints::load_with_identities(&mut storage).unwrap();
        let targets = self.people.iter().map(|person| &person.actor.target);
        let targets = targets.map(|target| (target.user_id.clone(), target.clone()));
        let commit = author_group_commit(
            &mut storage,
            &mut HostRng::new(host),
            &PrincipalSigner {
                user_id: &author.signer_user_id,
                device_id: "root",
                signing_public_key: &author.signer_public_key,
                signing_secret_key: &author.signer_secret_key,
                checkpoints,
            },
            &GroupCommitInput {
                organization_id: ORG_ID,
                organization_state_hash: &self.directory_hash,
                group_id,
                change,
                user_targets: &StringMap::from_pairs(targets),
                caller_keys: &signer.keys,
                signed_at: NOW_ISO,
                without_grant: &tearleads_core::canonical::StringSet::new(),
            },
        );
        let request = commit.unwrap().mutation.request().clone();
        let directory = compute_authored_policy_head(&request["organizationPolicy"]);
        self.directory_hash = directory.unwrap().state_hash;
        let devices = [Some(host), self.follows.then_some(&self.groups.host)];
        for policy in ["memberPolicy", "groupPolicy", "organizationPolicy"] {
            for device in devices.into_iter().flatten() {
                if request[policy].is_object() {
                    cache_policy(device, &request[policy]);
                }
            }
        }
        self.hand_out_keys();
    }

    fn hand_out_keys(&mut self) {
        let mut storage = HostStoragePort::new(&self.elsewhere);
        for id in [ADMIN_GRP, MEMBER_GRP] {
            let hash = cached_group(&self.elsewhere, id).state_hash;
            let policy = load_cached_group_policy(&mut storage, id, &hash).unwrap();
            for Person { keys, .. } in &mut self.people {
                for (epoch, secret) in opened_group_keys(&policy, keys) {
                    let _ = keys.group_secret_keys_by_epoch_id.insert(epoch, secret);
                }
            }
        }
    }

    fn policies(&self) -> StringMap<GroupPrincipalPolicyRef> {
        let ids = [ADMIN_GRP, MEMBER_GRP].into_iter();
        StringMap::from_pairs(ids.map(|id| (id.to_owned(), cached_group(&self.elsewhere, id))))
    }

    /// The metadata container as Alice would have signed it first, shared with the
    /// groups as they are.
    pub(super) fn folder(&self) -> Value {
        let folder = metadata_folder(&self.elsewhere, &self.people[ALICE].actor, &[]);
        create(&[&folder])["metadataProjection"].clone()
    }

    /// `folder` with a new key, wrapped for the groups as they are. Nothing on the
    /// signer's side asks whether he may still do that.
    pub(super) fn with_a_new_key(&self, folder: &Value, signer: usize) -> Value {
        let host = &self.elsewhere;
        let Person { actor, keys, .. } = &self.people[signer];
        let policies = self.policies().into_sorted_vec().into_iter();
        let policies = StringMap::from_pairs(policies.map(|(id, mut group)| {
            group.member_user_ids.push(self.id(signer));
            (id, group)
        }));
        let plan = build_container_rekey_plan(
            &PureRustBulkCrypto,
            &mut HostRng::new(host),
            &ContainerRotationPlanInput {
                projection: folder,
                keyring_entries_override: None,
                author: &actor.author,
                caller_keys: keys,
                user_targets: &StringMap::new(),
                group_policies: &policies,
                checkpoints: &RecipientCheckpoints::load(&mut HostStoragePort::new(host)).unwrap(),
                known_keks: &StringMap::new(),
                signed_at: NOW_ISO,
            },
        );
        plan.unwrap().writer_projection
    }

    /// `folder` as Alice signs it when somebody joins a group: with the same key.
    pub(super) fn with_the_same_key(&self, folder: &Value, (joined, level): (&str, &str)) -> Value {
        let host = &self.elsewhere;
        let Person { actor, keys, .. } = &self.people[ALICE];
        let policies = self.policies();
        let plan = build_container_share_plan(
            &PureRustBulkCrypto,
            &mut HostRng::new(host),
            folder,
            &ContainerShareRecipient::Group {
                policy: policies.get(joined).unwrap(),
                access_level: level,
            },
            &actor.author,
            keys,
            &policies,
            &RecipientCheckpoints::load(&mut HostStoragePort::new(host)).unwrap(),
            &StringMap::new(),
            NOW_ISO,
        );
        speculative_share_projection(folder, &plan.unwrap().head).unwrap()
    }

    /// Asks for a new group, while the server shows `folder` as the container.
    pub(super) fn create(&mut self, folder: &Value) -> Value {
        let signers = self.people.iter().map(|Person { actor, .. }| {
            json!({
                "userId": actor.author.signer_user_id,
                "deviceId": actor.author.signer_device_id,
                "keyFingerprint": actor.signer_fp,
                "publicKeyBase64": encode_canonical_base64(&actor.author.signer_public_key),
            })
        });
        let signers: Value = signers.collect();
        let targets = self.people.iter().map(|Person { actor, .. }| {
            json!({
                "userId": actor.target.user_id,
                "userDeviceStateHash": actor.target.user_device_state_hash,
                "userKeyEpoch": actor.target.user_key_epoch,
                "keyFingerprint": actor.target.key_fingerprint,
                "publicKeyBase64": encode_canonical_base64(&actor.target.public_key),
            })
        });
        let targets: Value = targets.collect();
        let Self {
            groups, elsewhere, ..
        } = self;
        groups.install_keys(&targets, &signers);
        let names = groups.know_names_folder(folder);
        let asked = groups.ask_plainly("createGroup", &json!({ "name": "Family Care" }));
        groups.answer_first_reads(Some(elsewhere), &names, asked)
    }

    /// Why the engine refuses `folder`, and the incidents that it has recorded.
    pub(super) fn refusal(&mut self, folder: &Value) -> (String, usize) {
        let done = self.create(folder);
        assert_eq!(done["activeHttpRequestIds"], json!([]), "{done}");
        let result = &done["lastWorkflowResult"];
        assert_eq!(result["ok"], false, "{done}");
        let error = result["error"].as_str().unwrap().to_owned();
        (error, self.incidents())
    }

    pub(super) fn incidents(&self) -> usize {
        let mut storage = HostStoragePort::new(&self.groups.host);
        list_security_incidents(&mut storage, 10).unwrap().len()
    }
}
