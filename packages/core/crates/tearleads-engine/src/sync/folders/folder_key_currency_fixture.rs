//! A folder below one that Bob was removed from, and what he can still open.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentRecord, DocumentSyncFailure,
    replace_document_container_links, upsert_document, upsert_document_projection,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind, read_document_text,
    set_document_text,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
    import_update_slice,
};
use crate::sync::mutations::{build_container_parent_wrap, rebase_container_writer_projection};
use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World, folder_in};
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, signer_keys_for};
use crate::test_support::{TestRng, seed_container, seed_founder};

use super::new_document::FolderForNewDocument;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::hex_lower;
use crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::keys::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::keys::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::keys::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
    unwrap_container_kek_from_wrap,
};
use crate::sync::keys::crypto_records::{DocumentUpdateRecordMeta, decrypt_document_loro_update};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_chains::TrustedUserChainHistory;
use crate::sync::runner::executor_doc_adopt_move::build_primed_doc_projection_from_create;
use crate::sync::runner::executor_doc_ops::build_document_create_plan_with_id;
use crate::sync::runner::executor_doc_promote::PreparedPromoteAttempt;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;

pub(super) const ROOT: &str = "ctr-root";
pub(super) const SUB: &str = "ctr-sub";
pub(super) const HOME: &str = "ctr-other";
pub(super) const NOTE: &str = "note-1";
pub(super) const DOCUMENT: &str = "doc-1";
pub(super) const SLOT: &str = "slot-1";
pub(super) const SECRET: &str = "written after Bob was removed";

pub(super) type Keks = StringMap<Zeroizing<[u8; 32]>>;

/// What the server says of `SUB`, which still has the key that Bob can open.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Served {
    /// That it does not follow the new key of `ROOT`.
    Honest,
    /// That it follows, beside the wrap that it had before.
    Relabelled,
    /// That it follows, beside a wrap that Bob made: he has the key of `SUB`, and
    /// the new key of `ROOT` to wrap it for is public.
    WrappedByBob,
}

pub(super) const EVERY_ANSWER: [Served; 3] =
    [Served::Honest, Served::Relabelled, Served::WrappedByBob];

/// `SUB` is in `ROOT`. Bob could open `ROOT` when `SUB` was made.
pub(super) struct Removed {
    pub(super) world: World,
    /// `SUB` below the key that `ROOT` got when Bob was removed, as an honest
    /// server sends it.
    pub(super) stale: Value,
    /// `SUB` before Carol could read it, when Bob had access to `ROOT`.
    pub(super) made_in: Value,
    /// What Bob opens with nothing but the key of `ROOT` that he had.
    pub(super) bobs_keys: Keks,
}

/// Everybody here knows that Alice founded the organization.
fn seed_folders(db: &mut NativeSqliteConnection) {
    seed_founder(db, "org-1", "alice");
    for id in [ROOT, HOME] {
        seed_container(db, id, "org-1", None, true);
    }
    seed_container(db, SUB, "org-1", Some(ROOT), false);
}

/// The database of a device that has not heard of the removal.
pub(super) fn device_from_before() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_765_000_000_000).unwrap();
    seed_folders(&mut db);
    db
}

pub(super) fn key_epoch_of(bundle: &Value) -> u32 {
    let epoch = bundle["contentKeyEpoch"].as_u64().unwrap_or(1);
    u32::try_from(epoch).unwrap()
}

pub(super) fn last_kek(projection: &Value) -> &Value {
    projection["containerKeks"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
}

pub(super) fn epoch_id(level: &Value) -> String {
    level["containerKeyEpochId"].as_str().unwrap().to_owned()
}

/// The key in the parent wrap of `folder`, opened with the key of its parent.
pub(super) fn open_below(
    parent_id: &str,
    parent_kek: &[u8; 32],
    folder: &Value,
) -> Zeroizing<[u8; 32]> {
    let pair = derive_container_kek_wrapping_key_pair(parent_id, parent_kek).unwrap();
    let wraps = last_kek(folder)["wraps"].as_array().unwrap();
    let wrap = wraps
        .iter()
        .find(|w| w["recipientKind"] == "container")
        .unwrap();
    unwrap_container_kek_from_wrap(
        &pair.secret_key,
        &hex_lower(&sha256_bytes(&pair.public_key)),
        wrap["kemCipherText"].as_str().unwrap(),
        wrap["wrappedKey"].as_str().unwrap(),
    )
    .unwrap()
}

/// `projection` with its folder named as one that follows its parent's key, which
/// opens `rewrapped` if that is given.
pub(super) fn relabel(projection: &Value, rewrapped: Option<&[u8; 32]>) -> Value {
    let mut out = projection.clone();
    let path = projection["path"].as_array().unwrap();
    let parent_state = &path[path.len() - 2]["state"];
    let levels = out["containerKeks"].as_array_mut().unwrap();
    let parent = levels[levels.len() - 2].clone();
    let (parent_id, parent_hash) = (epoch_id(&parent), parent["keyEpochHash"].clone());
    let level = levels.last_mut().unwrap();
    level["parentContainerKeyEpochId"] = json!(parent_id);
    level["keyEpoch"]["parentContainerKeyEpochId"] = json!(parent_id);
    level["keyEpochHash"] = json!(compute_container_key_epoch_hash(&level["keyEpoch"]).unwrap());
    let mut targets = Vec::new();
    for wrap in level["wraps"].as_array_mut().unwrap() {
        if wrap["recipientKind"] == "container" {
            wrap["recipientKeyEpochId"] = json!(parent_id);
            wrap["recipientKeyFingerprint"] = parent_hash.clone();
            if let Some(kek) = rewrapped {
                let (made, _) = build_container_parent_wrap(
                    &mut SplitMixRng(0xB0B),
                    wrap["containerKeyEpochId"].as_str().unwrap(),
                    wrap["wrapManifestHash"].as_str().unwrap(),
                    &crate::sync::mutations::ParentContainerWrapTarget {
                        container_id: parent_state["containerId"].as_str().unwrap(),
                        key_epoch_id: &parent_id,
                        key_epoch_hash: parent_hash.as_str().unwrap(),
                        public_key_b64: parent_state["containerKeyPublicKey"].as_str().unwrap(),
                    },
                    kek,
                )
                .unwrap();
                *wrap = made;
            }
        }
        targets.push(json!({
            "recipientKind": wrap["recipientKind"],
            "recipientId": wrap["recipientId"],
            "recipientKeyEpochId": wrap["recipientKeyEpochId"],
            "recipientKeyFingerprint": wrap["recipientKeyFingerprint"],
        }));
    }
    let hash = compute_container_kek_recipient_target_hash(&json!(targets)).unwrap();
    level["keyTargetHash"] = json!(hash);
    level["recipientTargets"] = Value::Null;
    out
}

/// The devices that folders name for `user`.
pub(in crate::sync) fn devices_of(user: &UserActor) -> TrustedUserChainHistory {
    TrustedUserChainHistory {
        user_id: user.target.user_id.clone(),
        root_signing_key_fingerprint: hex_lower(&sha256_bytes(&user.author.signer_public_key)),
        root_signing_public_key: user.author.signer_public_key.clone(),
        state_hashes_by_version: vec![(1, user.target.user_device_state_hash.clone())],
        devices: Vec::new(),
        head_version: 1,
    }
}

impl Removed {
    pub(super) fn new() -> Self {
        Self::with_sub(|_, sub| sub)
    }

    /// Carol was given access to `SUB` after `DOCUMENT` was made there.
    pub(super) fn shared_since() -> Self {
        Self::with_sub(|world, sub| {
            let rng = &mut SplitMixRng(0x5A);
            share_container_at(rng, &sub, &world.alice, &world.carol, "read", NOW).0
        })
    }

    pub(super) fn with_sub(then: impl FnOnce(&World, Value) -> Value) -> Self {
        let mut world = World::up_to_date();
        let sub = folder_in(&mut TestRng(91), &world.shared, SUB, &world.alice);
        let made_in = sub.clone();
        let sub = then(&world, sub);
        let stale = rebase_container_writer_projection(&sub, &world.current).unwrap();
        let bobs_keys = StringMap::from([(
            epoch_id(last_kek(&sub)),
            open_below(ROOT, &world.root.container_kek, &sub),
        )]);
        seed_folders(&mut world.db);
        Self {
            world,
            stale,
            made_in,
            bobs_keys,
        }
    }

    pub(super) fn served(&self, answer: Served) -> Value {
        match answer {
            Served::Honest => self.stale.clone(),
            Served::Relabelled => relabel(&self.stale, None),
            Served::WrappedByBob => {
                relabel(&self.stale, self.bobs_keys.values().next().map(|k| &**k))
            }
        }
    }

    pub(super) fn lane(&self) -> DefaultSyncLaneExecutor {
        self.lane_for(&self.world.alice)
    }

    pub(super) fn lane_for(&self, user: &UserActor) -> DefaultSyncLaneExecutor {
        let (alice, bob, carol) = (&self.world.alice, &self.world.bob, &self.world.carol);
        let mut exec = lane_of(user);
        for (identity, key) in signer_keys_for(&[alice, bob, carol]) {
            exec.register_trusted_signer_key(identity, key).unwrap();
        }
        for known in [alice, bob, carol] {
            exec.register_user_target(known.target.clone());
            let (id, devices) = (known.target.user_id.clone(), devices_of(known));
            let _ = exec.trusted_chain_histories.insert(id, devices);
        }
        exec.has_asked("org-1", ["alice", "bob", "carol"]);
        exec
    }

    /// Alice's lane, which has the key of `SUB` in memory if `knows_sub`.
    pub(super) fn lane_with(&self, knows_sub: bool) -> DefaultSyncLaneExecutor {
        if knows_sub {
            self.lane_that_knows_sub()
        } else {
            self.lane()
        }
    }

    /// `SUB`'s key is in memory since before Bob was removed.
    fn lane_that_knows_sub(&self) -> DefaultSyncLaneExecutor {
        let mut exec = self.lane();
        for (id, key) in &self.bobs_keys {
            let _ = exec
                .known_container_keks_mut()
                .insert(id.clone(), key.clone());
        }
        exec
    }

    /// A note with one edit that no server has seen.
    pub(super) fn write_note(&mut self, document_id: Option<&str>, folder: &str) {
        let db = &mut self.world.db;
        let note = create_document_with_peer_id(101).unwrap();
        initialize_document_kind(&note, "note").unwrap();
        set_document_text(&note, SECRET).unwrap();
        let attached = DocumentAttachment {
            slot_id: SLOT.to_owned(),
            name: "secret.txt".to_owned(),
            mime_type: Some("text/plain".to_owned()),
            byte_length: SECRET.len() as u64,
            content_sha256: hex_lower(&sha256_bytes(SECRET.as_bytes())),
        };
        add_document_attachments(&note, &[attached]).unwrap();
        let record = DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: NOTE.to_owned(),
            document_id: document_id.map(str::to_owned),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "write".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: NOW.to_owned(),
        };
        let _ = upsert_document(db, &record).unwrap();
        let projection = DocumentProjectionRecord {
            local_id: NOTE.to_owned(),
            document_id: document_id.map(str::to_owned),
            container_id: Some(folder.to_owned()),
            organization_id: Some("org-1".to_owned()),
            document_kind: "note".to_owned(),
            icon: None,
            title: "Note".to_owned(),
            updated_at: NOW.to_owned(),
        };
        upsert_document_projection(db, &projection, "", None).unwrap();
        if let Some(id) = document_id {
            replace_document_container_links(db, id, &[folder], NOW).unwrap();
        }
        queue_the_edit(db, 1, &export_updates_since(&note, None).unwrap());
    }

    /// Another edit of the note of [`Self::write_note`], which no server has seen. Whatever was
    /// sent is part of the note's history by then, and is not sent again.
    pub(super) fn edit_the_note(db: &mut NativeSqliteConnection, number: usize) {
        let note = reconstruct_document_from_storage(db, "documents", NOTE, 101);
        let note = note.unwrap().doc;
        let before = encode_version_vector(&note);
        set_document_text(&note, &format!("{SECRET}, {number}")).unwrap();
        let edit = export_updates_since(&note, Some(&before)).unwrap();
        queue_the_edit(db, number, &edit);
    }

    /// The edit of [`Self::write_note`] has been sent.
    pub(super) fn nothing_queued(&mut self) {
        let sql = "UPDATE document_history_updates SET update_id = NULL".to_owned();
        let bindings = Vec::new();
        let _ = self.world.db.exec(&SqlQuery { sql, bindings }).unwrap();
    }

    /// `DOCUMENT` as Alice made it in `folder`.
    pub(super) fn document_in(&self, folder: &Value) -> Value {
        Self::document_by(&self.world.alice, folder)
    }

    /// `DOCUMENT` as `user` made it in `folder`.
    pub(super) fn document_by(user: &UserActor, folder: &Value) -> Value {
        let id = folder["containerId"].as_str().unwrap();
        let folder = FolderForNewDocument::of(folder.clone(), "write").unwrap();
        let rng = &mut SplitMixRng(0xD0C5);
        let (author, made) = (&user.author, Some(DOCUMENT.to_owned()));
        let plan =
            build_document_create_plan_with_id(rng, author, id, &folder.target, made, NOW).unwrap();
        let attempt = PreparedPromoteAttempt {
            folder,
            used_primed: false,
            plan,
            seed: None,
            served_str: String::new(),
        };
        build_primed_doc_projection_from_create(id, &attempt).unwrap()
    }

    /// The document key in `bundle`, as Bob opens it.
    pub(super) fn bob_opens(
        &self,
        document_id: &str,
        bundle: &Value,
    ) -> Option<Zeroizing<[u8; 32]>> {
        unwrap_document_dek_from_targets(
            document_id,
            key_epoch_of(bundle),
            bundle["contentKeyCommitment"].as_str().unwrap(),
            bundle["targets"].as_array(),
            &self.bobs_keys,
        )
        .unwrap()
    }

    /// The text of `update`, as Bob reads it.
    pub(super) fn bob_reads(
        &self,
        document_id: &str,
        bundle: &Value,
        update: &Value,
    ) -> Option<String> {
        let key = self.bob_opens(document_id, bundle)?;
        let field = |name: &str| update[name].as_str().unwrap();
        let opened = decrypt_document_loro_update(
            &PureRustBulkCrypto,
            &key,
            &DocumentUpdateRecordMeta {
                organization_id: "org-1",
                document_id,
                content_key_epoch: key_epoch_of(bundle),
                update_id: field("id"),
                partial_start_vv: field("partialStartVersionVector"),
                partial_end_vv: field("partialEndVersionVector"),
                dependency_vv: field("dependencyVersionVector"),
            },
            field("plaintextHash"),
            field("encryptedData"),
        )
        .unwrap();
        let read = create_document_with_peer_id(9).unwrap();
        import_update_slice(&read, &opened).unwrap();
        Some(read_document_text(&read))
    }
}

/// An edit of `NOTE` waits to be sent.
fn queue_the_edit(db: &mut NativeSqliteConnection, number: usize, edit: &[u8]) {
    let update = DocumentHistoryUpdate {
        id: format!("local:upd-{number}"),
        app_kind: "documents".to_owned(),
        local_id: NOTE.to_owned(),
        update_data: encode_base64(edit),
        created_at: NOW.to_owned(),
        state: HistoryUpdateState::QueuedLocal {
            update_id: format!("11111111-1111-4111-8111-{number:012}"),
            partial: None,
            rekey_count: 0,
        },
    };
    append_history_updates(db, &[update]).unwrap();
}

/// `document` once its only folder is as it is in `folder`.
pub(super) fn served_in(document: &Value, folder: &Value) -> Value {
    let mut out = document.clone();
    let leaf = folder["path"].as_array().unwrap().last().unwrap();
    let targets = json!([{
        "containerId": folder["containerId"],
        "containerManifestHash": leaf["manifestHash"],
        "containerKeyEpochId": last_kek(folder)["containerKeyEpochId"],
        "containerKeyEpoch": last_kek(folder)["containerKeyEpoch"],
    }]);
    let hash = compute_document_content_key_target_hash(&targets).unwrap();
    out["documentKekTargets"]["documentKeyTargetHash"] = json!(hash);
    out["documentKekTargets"]["targets"] = targets;
    out["authorizingContainerPaths"] = json!([folder]);
    out
}
