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
use zeroize::Zeroizing;

use crate::admin_roster_vouching_fixtures::{
    ALICE, CAROL, NOW_ISO, ORG_ID, ORIGIN, RosterDevice, RosterUser, authed_chain_client,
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
use crate::sync::{artifact_from_json, hex_lower, persist_verified_container_path_checkpoints};
use crate::sync_container_query_helpers::{encode_container_query_response, share_container_at};
use crate::sync_container_repair_tests::build_updated_proj_from_req;
use crate::sync_container_stale_projection_helpers::folder_in;
use crate::sync_container_test_helpers::{
    SplitMixRng, UserActor, ack_from_mutation_request, make_root_plan,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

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

    /// Gives a folder a new key. As in the API, the folders below it that are shared with
    /// somebody need theirs in the same request.
    pub(crate) fn rekey_folder(&mut self, folder_id: &str, body: &[u8]) -> HttpResponse {
        let request: Value = serde_json::from_slice(body).unwrap();
        let ids_above = |folder: &Value| -> Vec<Value> {
            let path = folder["path"].as_array().unwrap().iter();
            path.map(|level| level["state"]["containerId"].clone())
                .collect()
        };
        let mut below: Vec<Value> = self
            .folders
            .iter()
            .map(|it| it["containerId"].clone())
            .collect();
        below.retain(|id| {
            let folder = self.folders.iter().find(|it| it["containerId"] == *id);
            *id != folder_id && ids_above(folder.unwrap()).contains(&json!(folder_id))
        });
        let carried = request["containerRekeys"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        if carried.len() != below.len() {
            let code = "container_descendant_rekeys_required";
            let needed = json!({ "error": "below", "code": code, "requiredContainerIds": below });
            return json_resp(409, &needed);
        }
        let mut ack = self.apply_rekey(folder_id, &request);
        if !carried.is_empty() {
            let apply = |request: &Value| {
                self.apply_rekey(request["event"]["objectId"].as_str().unwrap(), request)
            };
            ack["containerRekeys"] = carried.iter().map(apply).collect();
        }
        json_resp(200, &ack)
    }

    fn apply_rekey(&mut self, folder_id: &str, request: &Value) -> Value {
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
        let ack = ack_from_mutation_request(request, Some(state), None, parent_id, None);
        let renewed = build_updated_proj_from_req(folder, request, &ack);
        for folder in &mut self.folders {
            if folder["containerId"] == folder_id {
                *folder = renewed.clone();
            } else if let Some(moved) = rebase_container_writer_projection(folder, &renewed) {
                *folder = moved;
            }
        }
        self.renewed_folders.push(folder_id.to_owned());
        ack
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

    /// Shows the list `first` once, and then `chain`.
    pub(crate) fn replace_devices(
        &mut self,
        user_id: &str,
        first: &StatefulDeviceChainHttp,
        chain: &StatefulDeviceChainHttp,
    ) {
        let shown = json!({ "head": first.head, "links": first.links });
        let _ = self.shown_first.insert(user_id.to_owned(), shown);
        self.show_devices(user_id, chain);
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
        let alice = actor(&self.alice);
        self.add_direct_folder_of(rng, &alice, id, readers);
    }

    /// The same with a folder of `owner` in the owner's organization, where Bob's install
    /// has seen it.
    pub(crate) fn add_direct_folder_of(
        &mut self,
        rng: &mut TestRng,
        owner: &UserActor,
        id: &str,
        readers: &[&RosterUser],
    ) {
        let organization_id = &owner.author.organization_id;
        let root = make_root_plan(rng, organization_id, id, owner);
        let folder = self.share_by_name(owner, &root.writer_projection, readers);
        let head = folder["path"].as_array().unwrap().last().unwrap();
        let seen = AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: organization_id.clone(),
            object_id: id.to_owned(),
            epoch: head["state"]["epoch"].as_i64().unwrap(),
            manifest_hash: head["manifestHash"].as_str().unwrap().to_owned(),
            updated_at: NOW_ISO.to_owned(),
        };
        let _ = advance_access_manifest_checkpoint(&mut self.bob_device.db, &seen).unwrap();
        self.http.folders.push(folder);
        self.list_folder(
            id,
            0,
            &readers.iter().map(|user| user.user_id).collect::<Vec<_>>(),
        );
    }

    /// The same below `parent_id`, which has to be a folder of `owner`.
    pub(crate) fn add_direct_folder_below(
        &mut self,
        owner: &UserActor,
        parent_id: &str,
        id: &str,
        readers: &[&RosterUser],
    ) {
        let is_parent = |folder: &&Value| folder["containerId"] == parent_id;
        let parent = self.http.folders.iter().find(is_parent).unwrap();
        let child = folder_in(&mut SplitMixRng(23), parent, id, owner);
        let folder = self.share_by_name(owner, &child, readers);
        self.http.folders.push(folder);
        self.list_folder(
            id,
            1,
            &readers.iter().map(|user| user.user_id).collect::<Vec<_>>(),
        );
    }

    /// Bob's install holds a folder below `parent_id` that is shared with nobody by name.
    pub(crate) fn hold_folder_below(&mut self, parent_id: &str, id: &str) {
        let is_parent = |folder: &&Value| folder["containerId"] == parent_id;
        let parent = self.http.folders.iter().find(is_parent).unwrap();
        let child = folder_in(&mut SplitMixRng(31), parent, id, &actor(&self.alice));
        let db = &mut self.bob_device.db;
        seed_container(db, parent_id, ORG_ID, None, true);
        seed_container(db, id, ORG_ID, Some(parent_id), false);
        persist_verified_container_path_checkpoints(db, &child, NOW_ISO).unwrap();
    }

    fn share_by_name(&self, owner: &UserActor, folder: &Value, readers: &[&RosterUser]) -> Value {
        let mut rng = SplitMixRng(29);
        let mut share = |folder: &Value, user: &RosterUser, level: &str| {
            share_container_at(&mut rng, folder, owner, &actor(user), level, NOW_ISO).0
        };
        let mut folder = folder.clone();
        if owner.author.signer_user_id != self.bob.user_id {
            folder = share(&folder, &self.bob, "admin");
        }
        for reader in readers {
            folder = share(&folder, reader, "read");
        }
        folder
    }

    /// Bob's install has only seen Alice's keys, so she vouches for nobody.
    pub(crate) fn forget_that_alice_is_verified(&mut self) {
        let _ = self
            .bob_device
            .db
            .exec(&SqlQuery {
                sql: r#"UPDATE "trusted_user_identity_pins" SET provenance = 'observed'
                  WHERE user_id = ?1"#
                    .to_owned(),
                bindings: vec![SqlValue::Text(ALICE.to_owned())],
            })
            .unwrap();
    }

    /// What the server tells Bob's install about a folder. Nothing signs it.
    pub(crate) fn list_folder(&mut self, id: &str, depth: i64, readers: &[&str]) {
        let text = |value: &str| SqlValue::Text(value.to_owned());
        for user_id in readers {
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
                        text(user_id),
                        text(NOW_ISO),
                        SqlValue::Integer(depth),
                    ],
                })
                .unwrap();
        }
    }
}

/// Carol's devices before and after she adds a tablet, and the tablet, which makes folders
/// for her first key.
pub(crate) fn add_a_tablet(
    rng: &mut TestRng,
    carol: &RosterUser,
    chain: &mut StatefulDeviceChainHttp,
) -> ([StatefulDeviceChainHttp; 2], UserActor) {
    let before = chain.clone();
    let mut tablet = CarolWithTwoDevices::enroll(rng, carol, chain, "tablet");
    let (device_id, public_key, secret_key, _) = CarolWithTwoDevices::keys_of(&mut tablet);
    let mut on_the_tablet = actor(carol);
    let author = &mut on_the_tablet.author;
    let own_id = carol.device_id.as_str();
    author.signer_device_id = author.signer_device_id.replace(own_id, &device_id);
    author.signer_public_key = public_key;
    author.signer_secret_key = Zeroizing::new(secret_key);
    ([before, chain.clone()], on_the_tablet)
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
        let laptop = Self::enroll(rng, &carol, &mut phone.chain, "laptop");
        Self {
            carol,
            phone,
            laptop,
        }
    }

    fn enroll(
        rng: &mut TestRng,
        carol: &RosterUser,
        chain: &mut StatefulDeviceChainHttp,
        name: &str,
    ) -> RosterDevice {
        let dir = TempTestDir::new(name);
        let mut db = open_chacha_db(&dir, "client.db", 0x12);
        let clock = FixedClock(1_775_000_000_000);
        let enrolled = enroll_user_device(
            &mut db,
            &mut authed_chain_client(chain, &clock, CAROL),
            &PureRustBulkCrypto,
            rng,
            CAROL,
            &carol.root,
            Some(name),
            None,
            NOW_ISO,
        )
        .unwrap();
        assert!(matches!(enrolled, DeviceEnrollmentOutcome::Enrolled { .. }));
        RosterDevice {
            _dir: dir,
            db,
            chain: chain.clone(),
        }
    }

    /// [`add_a_tablet`] with the devices that she has now.
    pub(crate) fn add_a_tablet(
        &mut self,
        rng: &mut TestRng,
    ) -> ([StatefulDeviceChainHttp; 2], UserActor) {
        add_a_tablet(rng, &self.carol, &mut self.laptop.chain)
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
