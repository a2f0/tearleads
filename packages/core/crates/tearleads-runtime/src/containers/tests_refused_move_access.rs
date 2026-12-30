//! Owner-managed signed access transitions for [`super::World`] so refused-move
//! wake tests exercise real signed head updates alongside unsigned listings.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_core::canonical::StringMap;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerShareRecipient, build_container_share_plan,
    rebase_container_writer_projection,
};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;

use crate::containers::tests_refused_move_world::server::Server;
use crate::containers::tests_refused_move_world::{DEST, FOLDER, FOLDERS, World, sent};
use crate::documents::tests_child_projection_fixtures::{Reader, build_shared_container_fixture};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID;
use crate::remote::tests_remote_mutations_fixtures::{
    apply_mutation_to_projection, build_share_ack, full_projection, served,
};
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    LiveActor, build_doc_projection_for_container, call_ok, know_founder,
};

fn reader_for<'a>(actor: &'a LiveActor, level: &str) -> Reader<'a> {
    match level {
        "admin" => Reader::Admin(&actor.target),
        "write" => Reader::Write(&actor.target),
        _ => Reader::Read(&actor.target),
    }
}

fn sync_name_with_folder(name: &mut Value, folder_batch: &Value) {
    let folder_proj = &folder_batch["results"][0]["projection"];
    let auth = &mut name["results"][0]["projection"]["authorizingContainerPaths"][0];
    auth["path"] = folder_proj["path"].clone();
    auth["containerKeks"] = folder_proj["containerKeks"].clone();
    let bundles = name["bundles"].as_object_mut().unwrap();
    for (hash, bundle) in folder_batch["bundles"].as_object().unwrap() {
        bundles.insert(hash.clone(), bundle.clone());
    }
}

/// [`World`] backed by a separate admin owner whose signed `container.grant`
/// mutations can genuinely downgrade and restore the device user's access.
pub(crate) struct ManagedWorld {
    pub(crate) world: World,
    owner: LiveActor,
    full_projs: BTreeMap<String, Value>,
    grant_seq: u32,
}

fn install_managed_credentials(
    host: &crate::test_host::NativeCallbackHost,
    state: &mut crate::WasmEngineState,
    actor: &LiveActor,
    owner: &LiveActor,
) {
    let mut creds = actor.credentials_json(RUNTIME_SEED);
    let owner_creds = owner.credentials_json(RUNTIME_SEED);
    creds["signerPublicKeys"] = json!([{
        "userId": owner.author.signer_user_id,
        "deviceId": owner.author.signer_device_id,
        "keyFingerprint": owner.signer_fp,
        "publicKeyBase64": tearleads_core::keying::base64::encode_canonical_base64(
            &owner.author.signer_public_key
        ),
    }]);
    creds["userTargets"]
        .as_array_mut()
        .unwrap()
        .push(owner_creds["userTargets"][0].clone());
    let _ = call_ok(host, state, "syncInstallCredentials", &creds);
    know_founder(host, ORG_ID, &owner.author.signer_user_id);
}

type SeededTree = (
    crate::sync::tests_live_sync_fixtures::ContainerFixture,
    BTreeMap<String, Value>,
    BTreeMap<String, Value>,
    BTreeMap<String, Value>,
);

fn seed_managed_tree(
    host: &crate::test_host::NativeCallbackHost,
    owner: &LiveActor,
    actor: &LiveActor,
    root_level: &str,
    child_level: Option<&str>,
) -> SeededTree {
    let mut folders = BTreeMap::new();
    let mut names = BTreeMap::new();
    let mut full_projs = BTreeMap::new();
    let rng = &mut HostRng::new(host);
    let root_readers = [Reader::Admin(&owner.target), reader_for(actor, root_level)];
    let root = build_shared_container_fixture(
        rng,
        ORG_ID,
        ROOT_ID,
        None,
        None,
        &owner.author,
        &root_readers,
    );
    let root_full = full_projection(&root, &[&root]);
    folders.insert(ROOT_ID.to_owned(), served(&root_full));
    names.insert(
        ROOT_ID.to_owned(),
        build_doc_projection_for_container(
            rng,
            ORG_ID,
            ROOT_ID,
            &root,
            None,
            &format!("meta-{ROOT_ID}"),
            owner,
        )
        .projection,
    );
    full_projs.insert(ROOT_ID.to_owned(), root_full);

    for id in FOLDERS {
        let mut child_readers = vec![Reader::Admin(&owner.target)];
        if let Some(lvl) = child_level {
            child_readers.push(reader_for(actor, lvl));
        }
        let child = build_shared_container_fixture(
            rng,
            ORG_ID,
            id,
            Some((ROOT_ID, &root)),
            None,
            &owner.author,
            &child_readers,
        );
        let child_full = full_projection(&child, &[&root, &child]);
        folders.insert(id.to_owned(), served(&child_full));
        names.insert(
            id.to_owned(),
            build_doc_projection_for_container(
                rng,
                ORG_ID,
                id,
                &child,
                Some(&root),
                &format!("meta-{id}"),
                owner,
            )
            .projection,
        );
        full_projs.insert(id.to_owned(), child_full);
    }
    (root, folders, names, full_projs)
}

impl ManagedWorld {
    /// Builds a device with `ROOT_ID` at `root_level` and every child folder
    /// granted `child_level` (or inheriting from `ROOT_ID` when `None`), then
    /// attempts and parks a refused move of `FOLDER` into `DEST`.
    pub(crate) fn with_refused_move(root_level: &str, child_level: Option<&str>) -> Self {
        let (host, mut state, actor) = setup_authed_engine(false);
        let owner = LiveActor::new(19, ORG_ID, "owner-admin", "dev-owner");
        install_managed_credentials(&host, &mut state, &actor, &owner);

        let effective_child = child_level.unwrap_or(root_level);
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        set_local_level(&host, ROOT_ID, root_level);
        for id in FOLDERS {
            upsert_synced_ctr(&host, &mut state, id, Some(ROOT_ID), id, None);
            set_local_level(&host, id, effective_child);
        }
        let (root, folders, names, full_projs) =
            seed_managed_tree(&host, &owner, &actor, root_level, child_level);
        let server = Server {
            folders,
            names,
            refusal: json!({ "error": "denied" }),
            move_status: 403,
            pull_status: 200,
            listed: Vec::new(),
            removed: Vec::new(),
            root_ids_items: Vec::new(),
            revoke_prev_states: BTreeMap::new(),
            requests: Vec::new(),
        };
        let mut world = World::from_parts(host, state, server, actor, root);
        world.move_folder(FOLDER, DEST);
        assert_eq!(world.run(), [sent(FOLDER)], "sent once, then refused");
        world.assert_parked(FOLDER);
        Self {
            world,
            owner,
            full_projs,
            grant_seq: 1,
        }
    }

    /// Signs a new `container.grant` epoch on `container_id` giving `target`
    /// `level`, updating the mock server's served folder and metadata
    /// projections (and rebasing child paths when `container_id == ROOT_ID`).
    pub(crate) fn set_signed_access_for(
        &mut self,
        container_id: &str,
        target: &tearleads_engine::sync::mutations::UserEncryptionTarget,
        level: &str,
    ) {
        self.grant_seq += 1;
        let signed_at = format!("2026-04-08T00:00:{:02}.000Z", self.grant_seq);
        let mut caller_keys = CallerUnwrapKeys::default();
        let _ = caller_keys.user_secret_keys_by_fingerprint.insert(
            self.owner.target.key_fingerprint.clone(),
            self.owner.kem_sk.clone(),
        );
        let recipient = ContainerShareRecipient::User {
            target,
            access_level: level,
        };
        let mut proj = self.full_projs.get(container_id).unwrap().clone();
        let mut storage = HostStoragePort::new(self.world.host());
        let checkpoints = RecipientCheckpoints::load(&mut storage).unwrap();
        let plan = build_container_share_plan(
            &PureRustBulkCrypto,
            &mut HostRng::new(self.world.host()),
            &proj,
            &recipient,
            &self.owner.author,
            &caller_keys,
            &StringMap::new(),
            &checkpoints,
            &StringMap::new(),
            &signed_at,
        )
        .unwrap();
        let idx = proj["path"].as_array().unwrap().len() - 1;
        let prev_state = proj["path"][idx]["state"].clone();
        let ack = build_share_ack(&plan.request, &prev_state);
        apply_mutation_to_projection(&mut proj, &plan.request, &ack, true);

        let batch = served(&proj);
        self.world
            .server
            .folders
            .insert(container_id.to_owned(), batch.clone());
        if let Some(name) = self.world.server.names.get_mut(container_id) {
            sync_name_with_folder(name, &batch);
        }
        self.full_projs
            .insert(container_id.to_owned(), proj.clone());

        if container_id == ROOT_ID {
            for child_id in FOLDERS {
                let rebased = rebase_container_writer_projection(
                    self.full_projs.get(child_id).unwrap(),
                    &proj,
                )
                .unwrap();
                let child_batch = served(&rebased);
                self.world
                    .server
                    .folders
                    .insert(child_id.to_owned(), child_batch.clone());
                if let Some(name) = self.world.server.names.get_mut(child_id) {
                    sync_name_with_folder(name, &child_batch);
                }
                self.full_projs.insert(child_id.to_owned(), rebased);
            }
        }
    }

    pub(crate) fn set_signed_access(&mut self, container_id: &str, level: &str) {
        let target = self.world.actor().target.clone();
        self.set_signed_access_for(container_id, &target, level);
    }

    pub(crate) fn level(&self, id: &str) -> String {
        let mut storage = HostStoragePort::new(self.world.host());
        get_container(&mut storage, id)
            .unwrap()
            .unwrap()
            .effective_access_level
    }

    pub(crate) fn relaunch_with_owner(&mut self) {
        self.world.start();
        let actor = self.world.actor().clone();
        let owner = self.owner.clone();
        self.world.with_host_and_state(|host, state| {
            install_managed_credentials(host, state, &actor, &owner);
        });
    }

    pub(crate) fn downgrade_root_to_read(&mut self) {
        use crate::containers::tests_refused_move_world::{NOTHING, listed};
        self.set_signed_access(ROOT_ID, "read");
        let mut root_read = listed(ROOT_ID, ROOT_ID, "read");
        root_read["parentId"] = Value::Null;
        self.world.server.listed = vec![root_read];
        let _ = self.world.call("syncRequestCrawl", &json!({}));
        assert_eq!(
            self.world.run(),
            NOTHING,
            "downgrading access sends nothing"
        );
    }
}

fn set_local_level(host: &crate::test_host::NativeCallbackHost, id: &str, level: &str) {
    let mut storage = HostStoragePort::new(host);
    let mut ctr = get_container(&mut storage, id).unwrap().unwrap();
    level.clone_into(&mut ctr.effective_access_level);
    upsert_container(&mut storage, &ctr).unwrap();
}

#[test]
fn a_warm_root_membership_sweep_restoring_access_wakes_a_refused_move() {
    use crate::containers::tests_refused_move_world::{NOTHING, listed, root_ids_item};

    let mut managed = ManagedWorld::with_refused_move("admin", None);
    managed.downgrade_root_to_read();
    assert_eq!(
        (managed.level(FOLDER).as_str(), managed.level(DEST).as_str()),
        ("read", "read")
    );
    managed.world.assert_parked(FOLDER);

    let mut root_admin = listed(ROOT_ID, ROOT_ID, "admin");
    root_admin["parentId"] = Value::Null;
    managed.world.save_root_watermark();
    managed.world.server.root_ids_items = vec![root_ids_item(ROOT_ID, "admin")];
    managed.world.server.listed = vec![root_admin.clone()];
    let _ = managed.world.call("syncRequestCrawl", &json!({}));
    assert_eq!(
        managed.world.run(),
        NOTHING,
        "unsigned inflation must not wake"
    );
    assert_eq!(managed.level(FOLDER), "read");

    managed.set_signed_access(ROOT_ID, "admin");
    managed.world.save_root_watermark();
    managed.world.server.root_ids_items = vec![root_ids_item(ROOT_ID, "admin")];
    managed.world.server.listed = vec![root_admin];
    let _ = managed.world.call("syncRequestCrawl", &json!({}));
    assert_eq!(
        managed.world.run(),
        [sent(FOLDER)],
        "warm idsOnly root-membership sweep restoring verified access must wake refused move"
    );
    assert_eq!(managed.level(FOLDER), "admin");
    managed.world.assert_parked(FOLDER);

    let _ = managed.world.call("syncRequestCrawl", &json!({}));
    assert_eq!(
        managed.world.run(),
        NOTHING,
        "repeating restored level wakes nothing"
    );
}

#[test]
fn restart_recovery_re_enqueues_unsettled_listed_access_metadata_read() {
    use crate::containers::tests_refused_move_world::listed;
    use tearleads_client::repos::listed_places::find_listed_access;

    let mut managed = ManagedWorld::with_refused_move("read", Some("admin"));
    managed.set_signed_access(FOLDER, "write");
    let saved_folder = managed.world.server.folders.remove(FOLDER).unwrap();
    let _ = managed.world.list(vec![listed(FOLDER, ROOT_ID, "write")]);
    assert_eq!(
        find_listed_access(&mut HostStoragePort::new(managed.world.host()), FOLDER).unwrap(),
        Some("write")
    );
    assert_eq!(managed.level(FOLDER), "admin");

    managed
        .world
        .server
        .folders
        .insert(FOLDER.to_owned(), saved_folder);
    managed.relaunch_with_owner();
    let _ = managed.world.run();
    assert_eq!(
        find_listed_access(&mut HostStoragePort::new(managed.world.host()), FOLDER).unwrap(),
        None
    );
    assert_eq!(managed.level(FOLDER), "write");
}

#[test]
fn restoring_access_via_container_mutation_accept_wakes_refused_move() {
    use crate::containers::tests_refused_move_world::OTHER;

    let mut managed = ManagedWorld::with_refused_move("admin", None);
    managed.downgrade_root_to_read();
    assert_eq!(managed.level(FOLDER), "read");
    managed.world.assert_parked(FOLDER);

    // Restore ROOT_ID on server without any listing or root sweep, then run an
    // interactive container mutation (`remoteContainerMutation` revoke) on OTHER.
    // Its `accept_container_projection` call verifies ROOT_ID is "admin", wakes
    // FOLDER's parked refused move, and `finish_tape_workflow` schedules replay.
    let guest = LiveActor::new(29, ORG_ID, "guest-user", "dev-guest");
    managed.set_signed_access_for(OTHER, &guest.target, "read");
    managed.set_signed_access(ROOT_ID, "admin");
    let other_proj = managed.full_projs.get(OTHER).unwrap();
    let other_leaf_state = other_proj["path"].as_array().unwrap().last().unwrap()["state"].clone();
    managed
        .world
        .server
        .revoke_prev_states
        .insert(OTHER.to_owned(), other_leaf_state);
    let actor_creds = managed.world.actor().credentials_json(RUNTIME_SEED);
    let start = managed.world.call(
        "remoteContainerMutation",
        &json!({
            "operation": "revoke",
            "author": actor_creds["author"],
            "containerId": OTHER,
            "subjectId": guest.author.signer_user_id,
        }),
    );
    let before_reqs = managed.world.server.requests.len();
    let mut saw_containers_invalidation = false;
    let mut saw_revoke_ok = false;
    let mut step = start;
    while let Some((id, _, url, body)) =
        crate::sync::tests_live_sync_fixtures::find_http_effect(&step)
    {
        let (status, answer) = managed.world.server.answer(&url, &body);
        step = managed.world.with_host_and_state(|host, state| {
            crate::sync::tests_live_sync_fixtures::deliver_http_json(
                host, state, id, status, &answer,
            )
        });
        if step["lastWorkflowResult"]["ok"] == json!(true) {
            saw_revoke_ok = true;
        }
        if step["effects"].as_array().into_iter().flatten().any(|e| {
            e["sliceKeys"]
                .as_array()
                .is_some_and(|ks| ks.iter().any(|k| k == "containers"))
        }) {
            saw_containers_invalidation = true;
        }
    }
    let mut sent_moves: Vec<String> = managed.world.server.requests[before_reqs..]
        .iter()
        .filter(|path| path.ends_with("/move"))
        .cloned()
        .collect();
    sent_moves.extend(managed.world.run());
    assert!(saw_revoke_ok, "revoke workflow did not succeed: {step}");
    assert!(
        saw_containers_invalidation,
        "accept_container_projection access change must invalidate containers slice"
    );
    assert_eq!(managed.level(FOLDER), "admin");
    assert_eq!(
        sent_moves,
        [sent(FOLDER)],
        "refused move woken through accept_container_projection must replay without a listing"
    );
    managed.world.assert_parked(FOLDER);
}
