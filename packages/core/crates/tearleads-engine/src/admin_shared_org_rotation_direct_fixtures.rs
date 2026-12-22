//! Folders of a shared organization that are shared with its members by name, and a
//! member who removes a device.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::device_enrollments::get_user_device_enrollment;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{KeyingRefusal, read_artifact};
use tearleads_core::pqc::ml_dsa87_sign;

use crate::admin_roster_vouching_fixtures::{
    CAROL, NOW_ISO, ORG_ID, ORIGIN, RosterDevice, RosterUser, authed_chain_client,
};
use crate::admin_shared_org_rotation_fixtures::{Member, SharedOrg, SharedOrgHttp};
use crate::admin_shared_org_rotation_folder_fixtures::actor;
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, decode_enrollment_keys, enroll_user_device,
};
use crate::auth::device_management::{DeviceMutationActor, remove_user_device};
use crate::auth_device_enrollment_tests::StatefulDeviceChainHttp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::rebase_container_writer_projection;
use crate::sync::{artifact_from_json, hex_lower};
use crate::sync_container_query_helpers::{encode_container_query_response, share_container_at};
use crate::sync_container_repair_tests::build_updated_proj_from_req;
use crate::sync_container_stale_projection_helpers::folder_in;
use crate::sync_container_test_helpers::{SplitMixRng, ack_from_mutation_request, make_root_plan};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) const FOLDER: &str = "77777777-7777-4777-8777-777777777771";
pub(crate) const OTHER_FOLDER: &str = "77777777-7777-4777-8777-777777777772";

/// The folder that a request to `path` gives a new key.
pub(crate) fn rekeyed_folder(path: &str) -> Option<&str> {
    path.strip_prefix("/containers/")?.strip_suffix("/rekey")
}

fn leaf_state(folder: &Value) -> &Value {
    &folder["path"].as_array().unwrap().last().unwrap()["state"]
}

fn parent_hash(folder: &Value) -> Option<&Value> {
    let above = folder["path"].as_array().unwrap().iter().rev().nth(1)?;
    Some(&above["manifestHash"])
}

impl SharedOrgHttp {
    /// Answers with the folders that were asked for. One that is not there was deleted.
    pub(crate) fn show_folders(&self, body: &[u8]) -> HttpResponse {
        let asked: Value = serde_json::from_slice(body).unwrap();
        let mut missing = asked["containerIds"].as_array().unwrap().clone();
        let is_asked = |folder: &&Value| {
            let before = missing.len();
            missing.retain(|id| *id != folder["containerId"]);
            missing.len() < before
        };
        let served: Vec<&Value> = self.folders.iter().filter(is_asked).collect();
        let answer = encode_container_query_response(&served);
        let mut body: Value = serde_json::from_slice(&answer.body).unwrap();
        let failure =
            json!({ "status": 404, "code": "container_not_found", "error": "Container not found" });
        body["results"].as_array_mut().unwrap().extend(
            missing
                .iter()
                .map(|id| json!({ "containerId": id, "failure": failure })),
        );
        json_resp(200, &body)
    }

    pub(crate) fn rekey_folder(&mut self, folder_id: &str, body: &[u8]) -> HttpResponse {
        let request: Value = serde_json::from_slice(body).unwrap();
        let is_it = |folder: &&mut Value| folder["containerId"] == folder_id;
        let folder = self.folders.iter_mut().find(is_it).unwrap();
        // The API refuses a change that builds on an earlier state of the parent.
        let current = parent_hash(folder).unwrap_or(&Value::Null);
        assert_eq!(
            request["body"]["parentManifestHash"], *current,
            "{folder_id}"
        );
        let state = leaf_state(folder);
        let parent_id = state["parentContainerId"].as_str();
        let ack = ack_from_mutation_request(&request, Some(state), None, parent_id, None);
        let renewed = build_updated_proj_from_req(folder, &request, &ack);
        for folder in &mut self.folders {
            if folder["containerId"] == folder_id {
                *folder = renewed.clone();
            } else if let Some(moved) = rebase_container_writer_projection(folder, &renewed) {
                *folder = moved;
            }
        }
        self.renewed_folders.push(folder_id.to_owned());
        json_resp(200, &ack)
    }

    /// The epoch of the key of `user_id` that the folder's key is wrapped for.
    pub(crate) fn folder_epoch(&self, folder_id: &str, user_id: &str) -> u64 {
        let is_it = |folder: &&Value| folder["containerId"] == folder_id;
        let folder = self.folders.iter().find(is_it).unwrap();
        let heads = leaf_state(folder)["referencedUserDeviceHeads"]
            .as_array()
            .unwrap();
        let head = heads.iter().find(|head| head["userId"] == user_id).unwrap();
        head["userKeyEpoch"].as_u64().unwrap()
    }

    pub(crate) fn show_devices(&mut self, user_id: &str, chain: &StatefulDeviceChainHttp) {
        let user = self.users.get_mut(user_id).unwrap();
        user.1 = json!({ "head": chain.head, "links": chain.links });
    }
}

impl SharedOrg {
    /// Alice makes a folder and shares it by name with Bob, who may administer it, and
    /// with `readers`. It is listed in the directory that Bob's install holds.
    pub(crate) fn add_direct_folder(
        &mut self,
        rng: &mut TestRng,
        id: &str,
        readers: &[&RosterUser],
    ) {
        self.add_direct_folder_of(rng, ORG_ID, id, readers);
    }

    /// The same with a folder of `organization_id`, which Bob's install has seen there.
    pub(crate) fn add_direct_folder_of(
        &mut self,
        rng: &mut TestRng,
        organization_id: &str,
        id: &str,
        readers: &[&RosterUser],
    ) {
        let root = make_root_plan(rng, organization_id, id, &actor(&self.alice));
        let folder = self.share_by_name(&root.writer_projection, readers);
        let head = folder["path"].as_array().unwrap().last().unwrap();
        let seen = AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: organization_id.to_owned(),
            object_id: id.to_owned(),
            epoch: head["state"]["epoch"].as_i64().unwrap(),
            manifest_hash: head["manifestHash"].as_str().unwrap().to_owned(),
            updated_at: NOW_ISO.to_owned(),
        };
        let _ = advance_access_manifest_checkpoint(&mut self.bob_device.db, &seen).unwrap();
        self.http.folders.push(folder);
        self.list_folder(id, 0, readers);
    }

    /// The same below `parent_id`, which has to be a folder of
    /// [`Self::add_direct_folder`].
    pub(crate) fn add_direct_folder_below(
        &mut self,
        parent_id: &str,
        id: &str,
        readers: &[&RosterUser],
    ) {
        let alice = actor(&self.alice);
        let is_parent = |folder: &&Value| folder["containerId"] == parent_id;
        let parent = self.http.folders.iter().find(is_parent).unwrap();
        let child = folder_in(&mut SplitMixRng(23), parent, id, &alice);
        let folder = self.share_by_name(&child, readers);
        self.http.folders.push(folder);
        self.list_folder(id, 1, readers);
    }

    fn share_by_name(&self, folder: &Value, readers: &[&RosterUser]) -> Value {
        let mut alice = actor(&self.alice);
        let owner = leaf_state(folder)["organizationId"].as_str().unwrap();
        alice.author.organization_id = owner.to_owned();
        let mut rng = SplitMixRng(29);
        let mut share = |folder: &Value, user: &RosterUser, level: &str| {
            share_container_at(&mut rng, folder, &alice, &actor(user), level, NOW_ISO).0
        };
        let mut folder = share(folder, &self.bob, "admin");
        for reader in readers {
            folder = share(&folder, reader, "read");
        }
        folder
    }

    /// What the server tells Bob's install about a folder. Nothing signs it.
    pub(crate) fn list_folder(&mut self, id: &str, depth: i64, readers: &[&RosterUser]) {
        let text = |value: &str| SqlValue::Text(value.to_owned());
        for user in readers {
            let _ = self
                .bob_device
                .db
                .exec(&SqlQuery {
                    sql: r#"INSERT INTO "organization_read_model_container_grants"
                      (organization_id, container_id, subject_type, subject_id, sort_order,
                       access_level, created_at, depth, is_builtin, metadata_access_epoch,
                       metadata_access_state_hash, updated_at, user_id)
                      VALUES (?1, ?2, 'user', ?3, 0, 'read', ?4, ?5, 0, 1, 'hash', ?4, ?3)"#
                        .to_owned(),
                    bindings: vec![
                        text(ORG_ID),
                        text(id),
                        text(user.user_id),
                        text(NOW_ISO),
                        SqlValue::Integer(depth),
                    ],
                })
                .unwrap();
        }
    }
}

/// Carol, who has a phone and a laptop and removes the phone.
pub(crate) struct CarolWithTwoDevices {
    pub(crate) carol: RosterUser,
    /// It saw her devices last before it was removed.
    phone: RosterDevice,
    laptop: RosterDevice,
}

impl CarolWithTwoDevices {
    pub(crate) fn create(rng: &mut TestRng) -> Self {
        let (carol, mut phone) = RosterUser::create_with_device(rng, CAROL);
        let dir = TempTestDir::new("second-device");
        let mut db = open_chacha_db(&dir, "laptop.db", 0x12);
        let clock = FixedClock(1_775_000_000_000);
        let mut client = authed_chain_client(&mut phone.chain, &clock, CAROL);
        let enrolled = enroll_user_device(
            &mut db,
            &mut client,
            &PureRustBulkCrypto,
            rng,
            CAROL,
            &carol.root,
            Some("laptop"),
            None,
            NOW_ISO,
        )
        .unwrap();
        assert!(matches!(enrolled, DeviceEnrollmentOutcome::Enrolled { .. }));
        let laptop = RosterDevice {
            _dir: dir,
            db,
            chain: phone.chain.clone(),
        };
        Self {
            carol,
            phone,
            laptop,
        }
    }

    /// An organization that she is in. Bob's install has verified her through a link.
    pub(crate) fn organization(&self, rng: &mut TestRng) -> SharedOrg {
        let member = Member {
            user: &self.carol,
            pin: Some(IdentityPinProvenance::Link),
        };
        let mut org = SharedOrg::create(rng, &[member]);
        org.http.show_devices(CAROL, &self.laptop.chain);
        org
    }

    fn keys_of(device: &mut RosterDevice) -> (String, Vec<u8>, Vec<u8>, Vec<u8>) {
        let row = get_user_device_enrollment(&mut device.db, ORIGIN, CAROL).unwrap();
        let keys = decode_enrollment_keys(&row.unwrap()).unwrap();
        (
            keys.device_id,
            keys.signing_public_key,
            keys.signing_secret_key.to_vec(),
            keys.encapsulation_secret_key.to_vec(),
        )
    }

    /// The laptop removes the phone, which gives Carol a new key.
    pub(crate) fn remove_phone(&mut self, rng: &mut TestRng) -> StatefulDeviceChainHttp {
        let (phone_id, ..) = Self::keys_of(&mut self.phone);
        let (device_id, _, signing_key, decryption_key) = Self::keys_of(&mut self.laptop);
        let clock = FixedClock(1_775_000_000_000);
        let mut client = authed_chain_client(&mut self.laptop.chain, &clock, CAROL);
        let removed = remove_user_device(
            &mut self.laptop.db,
            &mut client,
            &PureRustBulkCrypto,
            rng,
            CAROL,
            &self.carol.root.signing_public_key,
            &self.carol.root.recovery_public_key,
            DeviceMutationActor::Device {
                device_id: &device_id,
                signing_secret_key: &signing_key,
                encapsulation_secret_key: &decryption_key,
            },
            &phone_id,
            NOW_ISO,
        )
        .unwrap();
        assert_eq!(removed.key_epoch, 2);
        self.laptop.chain.clone()
    }

    /// Her devices after the laptop gave her another new key.
    pub(crate) fn next_key_of_the_laptop(&mut self, rng: &mut TestRng) -> StatefulDeviceChainHttp {
        self.carol.renew_key(rng, &mut self.laptop);
        self.laptop.chain.clone()
    }

    /// The same devices, but the phone signed the last state, after its removal.
    pub(crate) fn signed_by_the_phone(
        &mut self,
        chain: &StatefulDeviceChainHttp,
    ) -> StatefulDeviceChainHttp {
        let (phone_id, public_key, secret_key, _) = Self::keys_of(&mut self.phone);
        let mut chain = chain.clone();
        let state = &mut chain.links.last_mut().unwrap()["state"];
        state["signerKind"] = json!("device");
        state["signerDeviceId"] = json!(phone_id);
        state["signerKeyFingerprint"] = json!(hex_lower(&sha256_bytes(&public_key)));
        let artifact = artifact_from_json(state).unwrap();
        let (hash, signed_bytes) = read_artifact(Some(&artifact), "state", |value| {
            let (state, _) = UserDeviceState::normalize_signed(value)?;
            Ok::<_, KeyingRefusal>((state.hash()?, state.signing_bytes()?))
        })
        .unwrap()
        .unwrap();
        let signature = ml_dsa87_sign(&signed_bytes, &secret_key, &[7; 32], &[], false).unwrap();
        state["signature"] = json!(encode_canonical_base64(&signature));
        chain.head.as_mut().unwrap()["stateHash"] = json!(hex_lower(&hash));
        chain
    }

    /// Her devices as if the phone had not been removed. It signs `new_keys` new keys on
    /// top of the state before that.
    pub(crate) fn branch_of_the_phone(
        &mut self,
        rng: &mut TestRng,
        new_keys: usize,
    ) -> StatefulDeviceChainHttp {
        for _ in 0..new_keys {
            self.carol.renew_key(rng, &mut self.phone);
        }
        self.phone.chain.clone()
    }
}
