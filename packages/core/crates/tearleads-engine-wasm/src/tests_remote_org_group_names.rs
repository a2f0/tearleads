//! Which container a new group's name may be sealed for. A server that could
//! choose the key would read the name.

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};

use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::group_metadata::{GroupMetadataKey, decrypt_group_metadata};
use tearleads_engine::admin::policy_snapshot::{group_policy_ref, load_cached_group_policy};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerRotationPlanInput, ContainerShareRecipient, GroupPrincipalPolicyRef,
    UserEncryptionTarget, build_container_rekey_plan, build_container_share_plan,
};

use super::*;
use crate::commands_remote_org_remat_plan::speculative_share_projection;
use crate::tests_child_projection_fixtures::{
    ROOT_CONTAINER_KEK, Reader, build_shared_container_fixture,
};

/// The metadata container of Alice's organization.
pub(super) const FOLDER_ID: &str = "66666666-6666-4666-8666-666666666666";
const OTHER_ORG: &str = "other-org";
const NOT_METADATA: &str = "only for the organization's metadata container";

pub(super) fn head_json(policy: &Value) -> Value {
    compute_authored_policy_head(policy).unwrap().to_json()
}

/// The newest policy of a group that this device has verified.
pub(super) fn cached_group(host: &NativeCallbackHost, group_id: &str) -> GroupPrincipalPolicyRef {
    let mut storage = HostStoragePort::new(host);
    let held = get_current_principal_policy_bundle(&mut storage, "group", group_id)
        .unwrap()
        .unwrap();
    let policy = load_cached_group_policy(&mut storage, group_id, &held.state_hash);
    group_policy_ref(&policy.unwrap())
}

impl Groups {
    /// The container, after the folder that it is in.
    pub(super) fn path(&self) -> Vec<&ContainerFixture> {
        self.home.iter().chain([&self.container]).collect()
    }

    /// Alice's container, shared with `group`.
    pub(super) fn shared_with(&self, group: &GroupPrincipalPolicyRef, actor: &LiveActor) -> Value {
        let projection = create(&self.path())["metadataProjection"].clone();
        let recipient = ContainerShareRecipient::Group {
            policy: group,
            access_level: "write",
        };
        self.shared_further(&projection, &recipient, actor)
    }

    /// The container of `projection` once `actor` has shared it with `recipient`.
    pub(super) fn shared_further(
        &self,
        projection: &Value,
        recipient: &ContainerShareRecipient<'_>,
        actor: &LiveActor,
    ) -> Value {
        let plan = build_container_share_plan(
            &PureRustBulkCrypto,
            &mut HostRng::new(&self.host),
            projection,
            recipient,
            &actor.author,
            &keys_of(actor),
            &StringMap::new(),
            &RecipientCheckpoints::load(&mut HostStoragePort::new(&self.host)).unwrap(),
            &StringMap::new(),
            NOW_ISO,
        )
        .unwrap();
        speculative_share_projection(projection, &plan.head).unwrap()
    }

    /// The container of `projection` with a new key, given to `group` as it is now.
    pub(super) fn rekeyed(
        &self,
        projection: &Value,
        group: GroupPrincipalPolicyRef,
        actor: &LiveActor,
    ) -> Value {
        let input = ContainerRotationPlanInput {
            projection,
            keyring_entries_override: None,
            author: &actor.author,
            caller_keys: &keys_of(actor),
            user_targets: &StringMap::from([
                (USER_ID.to_owned(), actor.target.clone()),
                (
                    BOB_ID.to_owned(),
                    UserEncryptionTarget {
                        user_id: BOB_ID.to_owned(),
                        ..live_actor(&self.fx.bob, ORG_ID).target
                    },
                ),
            ]),
            group_policies: &StringMap::from([(GROUP_ID.to_owned(), group)]),
            checkpoints: &RecipientCheckpoints::load(&mut HostStoragePort::new(&self.host))
                .unwrap(),
            known_keks: &StringMap::new(),
            signed_at: NOW_ISO,
        };
        build_container_rekey_plan(&PureRustBulkCrypto, &mut HostRng::new(&self.host), &input)
            .unwrap()
            .writer_projection
    }
}

pub(super) fn keys_of(actor: &LiveActor) -> CallerUnwrapKeys {
    let key = (actor.target.key_fingerprint.clone(), actor.kem_sk.clone());
    CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: StringMap::from([key]),
        group_secret_keys_by_epoch_id: StringMap::new(),
    }
}

/// The first state of the metadata container, as registration signs it, shared
/// with `more` as well.
pub(super) fn metadata_folder(
    host: &NativeCallbackHost,
    signer: &LiveActor,
    more: &[Reader<'_>],
) -> ContainerFixture {
    let [admins, members] = [ADMIN_GRP, MEMBER_GRP].map(|id| cached_group(host, id));
    let mut readers = vec![
        Reader::Group(&admins, "admin"),
        Reader::Group(&members, "read"),
    ];
    readers.extend(more);
    folder_shared_with(host, signer, &readers)
}

pub(super) fn folder_shared_with(
    host: &NativeCallbackHost,
    signer: &LiveActor,
    readers: &[Reader<'_>],
) -> ContainerFixture {
    let slot = metadata_slot(ORG_ID);
    let mut rng = HostRng::new(host);
    build_shared_container_fixture(
        &mut rng,
        ORG_ID,
        FOLDER_ID,
        None,
        Some(&slot),
        &signer.author,
        readers,
    )
}

/// Asks for a new group, with `path` as the metadata container.
pub(super) fn create(path: &[&ContainerFixture]) -> Value {
    let organization_id = path[0].proj_wire["organizationId"].as_str().unwrap();
    let requested = path[path.len() - 1].proj_wire["containerId"]
        .as_str()
        .unwrap();
    let batch = decode_container_writer_projections_batch(
        &projection_batch(organization_id, path),
        &[requested.to_owned()],
        &HeldProjectionCitations::default(),
    );
    let DecodedContainerProjectionItem::Projection { projection, .. } =
        batch.unwrap().results.remove(0)
    else {
        panic!("the server sent no projection");
    };
    json!({ "name": " Family Care ", "metadataProjection": projection })
}

impl Groups {
    /// A container signed with `signer`'s key, which Alice can open too.
    fn container_by(
        &self,
        signer: &TestKeys,
        organization_id: &str,
        parent: Option<(&str, &ContainerFixture)>,
        slot: Option<&str>,
    ) -> ContainerFixture {
        let mut actor = live_actor(signer, organization_id);
        actor.target = live_actor(&self.fx.alice, organization_id).target;
        container(&self.host, FOLDER_ID, parent, slot, &actor)
    }

    /// Why the engine refuses to create a group when the server answered with
    /// `path` for the metadata container.
    fn refusal_for(&mut self, path: &[&ContainerFixture]) -> String {
        self.refusal(&create(path))
    }

    /// Why the engine refuses to create a group as `change` asks.
    fn refusal(&mut self, change: &Value) -> String {
        let answered = self.ask("createGroup", change);
        let result = &answered["lastWorkflowResult"];
        assert_eq!(answered["activeHttpRequestIds"], json!([]), "{answered}");
        assert_eq!(result["ok"], false, "{answered}");
        result["error"].as_str().unwrap().to_owned()
    }
}

#[test]
fn a_new_name_is_sealed_under_the_metadata_container_key() {
    let mut groups = Groups::new();
    let created = groups.create();
    let payload = &created.body["initialGroupPolicy"]["encryptedPayload"];
    let name = decrypt_group_metadata(
        &PureRustBulkCrypto,
        &GroupMetadataKey {
            organization_id: ORG_ID,
            container_id: FOLDER_ID,
            container_key_epoch_id: &groups.folder.key_epoch_id,
            key_material: &ROOT_CONTAINER_KEK,
        },
        GROUP_ID,
        payload["ciphertext"].as_str().unwrap(),
    );
    assert_eq!(name.unwrap(), "Family Care");
    // The server must not see the name anywhere else.
    let mut sent: Vec<&String> = created.body.as_object().unwrap().keys().collect();
    sent.sort();
    assert_eq!(
        sent,
        ["groupId", "initialGroupPolicy", "organizationPolicy"]
    );
}

#[test]
fn a_name_is_not_sealed_under_a_key_that_no_trusted_signer_vouches_for() {
    let mut groups = Groups::new();
    let forged = metadata_folder(&groups.host, &live_actor(&gen_keys(0xA1), ORG_ID), &[]);
    let error = groups.refusal_for(&[&forged]);
    assert!(error.contains("missing trusted"), "{error}");
}

#[test]
fn a_name_is_not_sealed_under_the_key_of_a_signer_who_never_was_an_admin() {
    let mut groups = Groups::new();
    let mut bob = live_actor(&groups.fx.bob, ORG_ID);
    BOB_ID.clone_into(&mut bob.author.signer_user_id);
    BOB_ID.clone_into(&mut bob.target.user_id);
    let replaced = metadata_folder(&groups.host, &bob, &[]);
    let mut change = create(&[&replaced]);
    // Alice knows Bob's key, as she does that of anyone she shared with.
    change["signerPublicKeys"] = json!([{
        "userId": BOB_ID,
        "deviceId": bob.author.signer_device_id,
        "keyFingerprint": bob.signer_fp,
        "publicKeyBase64": encode_canonical_base64(&bob.author.signer_public_key),
    }]);
    let error = groups.refusal(&change);
    assert!(error.contains("not an admin"), "{error}");
}

#[test]
fn a_name_is_not_sealed_for_another_container_of_the_organization() {
    let mut groups = Groups::new();
    let shared = groups.container_by(&gen_keys(0x81), ORG_ID, None, None);
    let error = groups.refusal_for(&[&shared]);
    assert!(error.contains(NOT_METADATA), "{error}");

    // The metadata container is a root, which shares its key with no parent.
    let above = Some((FOLDER_ID, &shared));
    let slot = metadata_slot(ORG_ID);
    let child = groups.container_by(&gen_keys(0x81), ORG_ID, above, Some(&slot));
    let error = groups.refusal_for(&[&shared, &child]);
    assert!(error.contains(NOT_METADATA), "{error}");
}

#[test]
fn a_name_is_not_sealed_for_a_container_that_admins_do_not_list() {
    let mut groups = Groups::new();
    // Alice administers the organization. So did anyone since removed from it,
    // whose signature on a new container looks no different.
    let decoy = container(
        &groups.host,
        CONTAINER_ID,
        None,
        Some(&metadata_slot(ORG_ID)),
        &live_actor(&groups.fx.alice, ORG_ID),
    );
    let error = groups.refusal_for(&[&decoy]);
    assert!(error.contains(NOT_METADATA), "{error}");
}

#[test]
fn a_name_is_not_sealed_for_the_readers_of_another_organization() {
    let mut groups = Groups::new();
    for slot in [metadata_slot(OTHER_ORG), metadata_slot(ORG_ID)] {
        let other = groups.container_by(&gen_keys(0x81), OTHER_ORG, None, Some(&slot));
        let error = groups.refusal_for(&[&other]);
        assert!(error.contains(NOT_METADATA), "{error}");
    }

    // Below a root, another organization may claim any slot but its own.
    let actor = live_actor(&gen_keys(0x81), OTHER_ORG);
    let parent = container(&groups.host, "parent", None, None, &actor);
    let slot = metadata_slot(ORG_ID);
    let above = Some(("parent", &parent));
    let child = groups.container_by(&gen_keys(0x81), OTHER_ORG, above, Some(&slot));
    let error = groups.refusal_for(&[&parent, &child]);
    assert!(error.contains(NOT_METADATA), "{error}");
}

#[test]
fn a_name_is_not_sealed_under_a_key_the_container_has_moved_on_from() {
    let mut groups = Groups::new();
    let _ = advance_access_manifest_checkpoint(
        &mut HostStoragePort::new(&groups.host),
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: FOLDER_ID.to_owned(),
            epoch: 2,
            manifest_hash: "b".repeat(64),
            updated_at: NOW_ISO.to_owned(),
        },
    )
    .unwrap();
    // The page's copy may be old without the server being at fault.
    let asked = groups.ask("createGroup", &create(&[&groups.folder]));
    let answer = projection_batch(ORG_ID, &[&groups.folder]);
    let (error, incidents) = groups.refusal_after_reading(&asked, &answer);
    assert!(error.contains("older than the local checkpoint"), "{error}");
    assert_eq!(incidents, 1);
}
