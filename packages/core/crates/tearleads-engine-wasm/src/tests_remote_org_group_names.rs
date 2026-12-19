//! Which container a new group's name may be sealed for. A server that could
//! choose the key would read the name.

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};

use tearleads_engine::admin::group_metadata::{GroupMetadataKey, decrypt_group_metadata};
use tearleads_engine::blobs::PureRustBulkCrypto;

use super::*;
use crate::tests_child_projection_fixtures::ROOT_CONTAINER_KEK;

fn metadata_slot(organization_id: &str) -> String {
    derive_organization_metadata_container_system_slot(organization_id).unwrap()
}

impl Groups {
    /// Has the server answer with another container, which Alice can open too.
    fn refusal_for(&mut self, signer: &TestKeys, slot: Option<&str>, organization: &str) -> String {
        let mut actor = live_actor(signer, organization);
        actor.target = live_actor(&self.fx.alice, organization).target;
        self.container = root_container(&self.host, slot, &actor);
        self.refusal()
    }

    /// Why the engine refuses to create a group.
    fn refusal(&mut self) -> String {
        let answered = self.ask_with_container("createGroup", &create());
        let result = &answered["lastWorkflowResult"];
        assert_eq!(answered["activeHttpRequestIds"], json!([]), "{answered}");
        assert_eq!(result["ok"], false, "{answered}");
        result["error"].as_str().unwrap().to_owned()
    }
}

#[test]
fn a_new_name_is_sealed_under_the_metadata_container_key() {
    let mut groups = Groups::new();
    let created = groups.commit("createGroup", &create());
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
    let error = groups.refusal_for(&gen_keys(0xA1), Some(&metadata_slot(ORG_ID)), ORG_ID);
    assert!(error.contains("missing trusted"), "{error}");
}

#[test]
fn a_name_is_sealed_only_for_the_metadata_container_of_its_organization() {
    let other = "other-org";
    for (slot, organization) in [(None, ORG_ID), (Some(metadata_slot(other)), other)] {
        let mut groups = Groups::new();
        let error = groups.refusal_for(&gen_keys(0x81), slot.as_deref(), organization);
        assert!(
            error.contains("only for the organization's metadata container"),
            "{error}"
        );
    }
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
    let error = groups.refusal();
    assert!(error.contains("older than the local checkpoint"), "{error}");
}
