//! A backup is a file that anybody can have written. What it says of the user's own
//! root folder must not decide who can read the next note.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_precision_loss
)]

use serde_json::{Value, json};
use tearleads_client::backup::table::{BackupIndex, BackupRow, BackupSqlValue, BackupTable};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::containers::{upsert_container, upsert_verified_session_root};
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::schema::all_tables;
use tearleads_core::canonical::StringMap;
use tearleads_engine::backup::database::{read_backup_database, restore_backup_database};
use tearleads_engine::sync::crypto_dek::unwrap_document_dek_from_targets;
use zeroize::Zeroizing;

use crate::WasmEngineState;
use crate::host_bridge::{EngineHostCallbacks as _, HostRng, HostStoragePort};
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{
    ROOT_CONTAINER_KEK, build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::tests_live_sync::{
    ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine, start_authed_engine,
};
use crate::tests_live_sync_fixtures::{
    ContainerFixture, LiveActor, call_ok, deliver_http_json, find_http_effect,
};
use crate::tests_mutations::ROOT_ID;
use crate::tests_session_root::{
    ask_root, name_root, pin_identity, remote_root_row, replay_answer, replay_step, root_batch,
    root_incidents, selected_root, verified_root,
};

const NOW: &str = "2026-04-07T00:01:00.000Z";
/// A folder below the user's root that the user has shared with Bob.
const SHARED: &str = "40000000-0000-4000-8000-0000000000d1";
/// Its key, which Bob has too.
const SHARED_KEK: [u8; 32] = [0x6E; 32];

/// A backup, and what else somebody has put into the file.
pub(crate) struct BackupFile {
    tables: Vec<BackupTable>,
    indexes: Vec<BackupIndex>,
}

impl BackupFile {
    pub(crate) fn of(host: &NativeCallbackHost) -> Self {
        let exported = read_backup_database(&mut HostStoragePort::new(host)).unwrap();
        Self {
            tables: exported.tables,
            indexes: exported.indexes,
        }
    }

    /// The file has `name` too, as `host` has it. Earlier versions exported it.
    pub(crate) fn with(mut self, host: &NativeCallbackHost, name: &str) -> Self {
        let rows = HostStoragePort::new(host).exec(&SqlQuery {
            sql: format!("SELECT * FROM \"{name}\""),
            bindings: Vec::new(),
        });
        let rows: Vec<BackupRow> = rows.unwrap().rows.iter().map(backup_row).collect();
        assert!(!rows.is_empty(), "{name}");
        let table = all_tables().into_iter().find(|it| it.name == name);
        self.tables.retain(|it| it.name != name);
        self.tables.push(BackupTable {
            name: name.to_owned(),
            sql: table.unwrap().create_sql.to_owned(),
            columns: rows[0]
                .fields
                .iter()
                .map(|(name, _)| name.clone())
                .collect(),
            rows,
        });
        self
    }

    pub(crate) fn restore_onto(&self, host: &NativeCallbackHost) {
        let now_ms = host.now_ms();
        let storage = &mut HostStoragePort::new(host);
        let restored =
            restore_backup_database(storage, &self.tables, &self.indexes, "peer", now_ms, NOW);
        let _ = restored.unwrap();
    }
}

fn backup_row(row: &tearleads_client::ports::SqlRow) -> BackupRow {
    let field = |(name, value): (&String, &SqlValue)| {
        let value = match value {
            SqlValue::Null => BackupSqlValue::Null,
            SqlValue::Text(text) => BackupSqlValue::String(text.clone()),
            SqlValue::Integer(number) => BackupSqlValue::Number(*number as f64),
            other => panic!("{name}: {other:?}"),
        };
        (name.clone(), value)
    };
    BackupRow {
        fields: row.columns.iter().map(field).collect(),
    }
}

/// The user's device with both folders, on which `root` counts as the user's own.
fn device_with_root(root: Option<&str>) -> (NativeCallbackHost, WasmEngineState, LiveActor) {
    let (host, state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    let storage = &mut HostStoragePort::new(&host);
    let mut shared = remote_root_row(SHARED, ORG_ID);
    shared.parent_id = Some(ROOT_ID.to_owned());
    for folder in [remote_root_row(ROOT_ID, ORG_ID), shared] {
        upsert_container(storage, &folder).unwrap();
    }
    if let Some(root) = root {
        upsert_verified_session_root(storage, &verified_root(ORG_ID, root, USER_ID)).unwrap();
    }
    (host, state, actor)
}

/// A backup of the user that names the shared folder as the user's own root.
fn prepared_file() -> BackupFile {
    let (host, _, _) = device_with_root(Some(SHARED));
    BackupFile::of(&host).with(&host, "verified_session_roots")
}

/// The root and the shared folder, as the user has signed them.
fn folders(host: &NativeCallbackHost, actor: &LiveActor) -> [ContainerFixture; 2] {
    let bob = LiveActor::new(78, ORG_ID, "user-bob", "device-bob");
    let rng = &mut HostRng::new(host);
    let root = build_container_fixture(rng, ORG_ID, ROOT_ID, actor);
    let parent = Some((ROOT_ID, &root));
    let shared = build_container_fixture_impl(rng, ORG_ID, SHARED, parent, None, actor, Some(&bob));
    [root, shared]
}

/// Writes a note where the page puts new notes, and returns what the app sends for it.
fn send_new_note(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    [root, shared]: &[ContainerFixture; 2],
) -> Value {
    let place = ask_root(host, ORG_ID, Some(USER_ID)).root_container_id;
    let note = json!({
        "localId": "note-1", "containerId": place, "organizationId": ORG_ID,
        "documentKind": "note", "title": "note", "text": "note", "userId": USER_ID,
        "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(host, state, "saveDocument", &note);
    let mut step = replay_step(host, state);
    for _ in 0..6 {
        let (id, _, url, body) = find_http_effect(&step).expect("a request");
        if url.ends_with("/documents") {
            return body;
        }
        assert!(
            url.contains("/containers/writer-projections/query"),
            "{url}"
        );
        let path = if body["containerIds"][0] == json!(SHARED) {
            vec![root, shared]
        } else {
            vec![root]
        };
        step = deliver_http_json(host, state, id, 200, &projection_batch(ORG_ID, &path));
    }
    panic!("the note is not sent");
}

/// Whether somebody with the key of `folder` can read the note that `sent` creates.
fn is_opened_by(sent: &Value, folder: &ContainerFixture, kek: [u8; 32]) -> bool {
    let bundle = &sent["contentKeyBundle"];
    let keys = StringMap::from([(folder.key_epoch_id.clone(), Zeroizing::new(kek))]);
    unwrap_document_dek_from_targets(
        sent["event"]["objectId"].as_str().unwrap(),
        1,
        bundle["signedBundle"]["contentKeyCommitment"]
            .as_str()
            .unwrap(),
        bundle["targets"].as_array(),
        &keys,
    )
    .unwrap()
    .is_some()
}

#[test]
fn a_restored_backup_does_not_choose_who_reads_new_notes() {
    let (host, _, actor) = device_with_root(Some(ROOT_ID));
    prepared_file().restore_onto(&host);
    let mut state = start_authed_engine(&host, &actor, true);

    let folders = folders(&host, &actor);
    let sent = send_new_note(&host, &mut state, &folders);
    let [root, shared] = &folders;
    assert_eq!(
        (
            is_opened_by(&sent, root, ROOT_CONTAINER_KEK),
            is_opened_by(&sent, shared, SHARED_KEK),
        ),
        (true, false)
    );
}

/// This device knew no root yet, so the first sign-in has to say which one it is.
#[test]
fn a_new_device_learns_its_root_at_the_sign_in_and_not_from_a_backup() {
    let (honest, _, _) = device_with_root(Some(ROOT_ID));
    let honest = BackupFile::of(&honest).with(&honest, "verified_session_roots");
    for (case, file) in [("honest", honest), ("prepared", prepared_file())] {
        let host = NativeCallbackHost::open_memory().unwrap();
        let _ = call_ok(
            &host,
            &mut WasmEngineState::new(),
            "migrateSchema",
            &json!({}),
        );
        file.restore_onto(&host);
        let offline = ask_root(&host, "", None);
        assert_eq!(offline.local_root_container_id, None, "{case}");

        let (_, _, actor) = setup_authed_engine(false);
        let mut state = start_authed_engine(&host, &actor, true);
        name_root(&mut state, ROOT_ID);
        let to_check = Some((ROOT_ID.to_owned(), true));
        assert_eq!(selected_root(&host, &state), to_check, "{case}");
        let batch = root_batch(&host, ORG_ID, ROOT_ID, &actor);
        let _ = replay_answer(&host, &mut state, 200, &batch);
        let known = ask_root(&host, ORG_ID, Some(USER_ID)).root_container_id;
        assert_eq!(known.as_deref(), Some(ROOT_ID), "{case}");
        assert_eq!(root_incidents(&host).len(), 0, "{case}");
    }
}
