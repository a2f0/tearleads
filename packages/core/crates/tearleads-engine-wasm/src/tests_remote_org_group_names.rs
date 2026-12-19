//! Which container a new group's name may be sealed for. A server that could
//! choose the key would read the name.

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};

use tearleads_engine::admin::group_metadata::{GroupMetadataKey, decrypt_group_metadata};
use tearleads_engine::blobs::PureRustBulkCrypto;

use super::*;
use crate::tests_child_projection_fixtures::ROOT_CONTAINER_KEK;

const OTHER_ORG: &str = "other-org";
const NOT_METADATA: &str = "only for the organization's metadata container";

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
        container(&self.host, CONTAINER_ID, parent, slot, &actor)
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
            container_id: CONTAINER_ID,
            container_key_epoch_id: &groups.container.key_epoch_id,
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
    let slot = metadata_slot(ORG_ID);
    let forged = groups.container_by(&gen_keys(0xA1), ORG_ID, None, Some(&slot));
    let error = groups.refusal_for(&[&forged]);
    assert!(error.contains("missing trusted"), "{error}");
}

#[test]
fn a_name_is_not_sealed_under_the_key_of_a_signer_who_never_was_an_admin() {
    let mut groups = Groups::new();
    let mut bob = live_actor(&groups.fx.bob, ORG_ID);
    BOB_ID.clone_into(&mut bob.author.signer_user_id);
    BOB_ID.clone_into(&mut bob.target.user_id);
    let replaced = build_container_fixture_impl(
        &mut HostRng::new(&groups.host),
        ORG_ID,
        CONTAINER_ID,
        None,
        Some(&metadata_slot(ORG_ID)),
        &bob,
        Some(&live_actor(&groups.fx.alice, ORG_ID)),
    );
    let mut change = create(&[&replaced]);
    // Alice knows Bob's key, as she does that of anyone she shared with.
    change["signerPublicKeys"] = json!([{
        "userId": BOB_ID,
        "deviceId": bob.author.signer_device_id,
        "keyFingerprint": bob.signer_fp,
        "publicKeyBase64": encode_canonical_base64(&bob.author.signer_public_key),
    }]);
    let error = groups.refusal(&change);
    assert!(error.contains("missing trusted"), "{error}");
}

#[test]
fn a_name_is_not_sealed_for_another_container_of_the_organization() {
    let mut groups = Groups::new();
    let shared = groups.container_by(&gen_keys(0x81), ORG_ID, None, None);
    let error = groups.refusal_for(&[&shared]);
    assert!(error.contains(NOT_METADATA), "{error}");
}

#[test]
fn a_name_is_not_sealed_for_the_readers_of_another_organization() {
    let mut groups = Groups::new();
    let slot = metadata_slot(OTHER_ORG);
    let other = groups.container_by(&gen_keys(0x81), OTHER_ORG, None, Some(&slot));
    let error = groups.refusal_for(&[&other]);
    assert!(error.contains(NOT_METADATA), "{error}");

    // Below a root, another organization may claim any slot but its own.
    let mut groups = Groups::new();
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
            object_id: CONTAINER_ID.to_owned(),
            epoch: 2,
            manifest_hash: "b".repeat(64),
            updated_at: NOW_ISO.to_owned(),
        },
    )
    .unwrap();
    let current = container(
        &groups.host,
        CONTAINER_ID,
        None,
        Some(&metadata_slot(ORG_ID)),
        &live_actor(&groups.fx.alice, ORG_ID),
    );
    let error = groups.refusal_for(&[&current]);
    assert!(error.contains("older than the local checkpoint"), "{error}");
}
