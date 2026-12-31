//! A record that an edit creates may have had an earlier local copy, whose changes
//! the server already has: the user's own contact card has the same local name in
//! every database, and a folder can be renamed before its name was read. The edit
//! must not go on under the writer number of that copy.

#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::documents::get_document;
use tearleads_engine::auth::derive_system_container_id;
use tearleads_engine::crdt::decode_version_vector;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::derive_record_peer_id;

use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::{ROOT_ID, mark_container_synced, setup_local_root};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID};
use crate::sync::tests_live_sync_fixtures::call_ok;
use crate::test_host::{NativeCallbackHost, rename_container_proto};

const CARD: &str = "self_contact_v1_card";
const FOLDER: &str = "folder-1";

struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
}

/// A device with an empty database. The seed is the same on each of them.
fn device(random: u64) -> Device {
    let (host, state) = setup_local_root();
    host.start_rng_at(random);
    Device { host, state }
}

impl Device {
    fn call(&mut self, command: &str, mut params: Value) -> Value {
        let fields = params.as_object_mut().unwrap();
        fields.insert("runtimePeerSeed".to_owned(), RUNTIME_SEED.into());
        fields.insert("userId".to_owned(), USER_ID.into());
        call_ok(&self.host, &mut self.state, command, &params)
    }

    /// The writer numbers in the record's history, and the salt in its row.
    fn writers(&self, app_kind: &str, local_id: &str) -> (Vec<u64>, Option<String>) {
        let mut storage = HostStoragePort::new(&self.host);
        let row = get_document(&mut storage, app_kind, local_id)
            .unwrap()
            .unwrap();
        let version = decode_version_vector(Some(&row.snapshot_end_version)).unwrap();
        (version.keys().copied().collect(), row.peer_salt)
    }

    /// Creates the card, closes it, and changes it.
    fn write_card(&mut self) {
        let mut req = crate::test_host::open_session_req(CARD, RUNTIME_SEED, Some(ROOT_ID), true);
        req.user_id = Some(USER_ID.to_owned());
        req.document_kind = Some("contact".to_owned());
        let _ = req
            .initial_fields
            .insert("isSelf".to_owned(), "true".to_owned());
        let _ = crate::test_host::open_session_proto(&self.host, &mut self.state, &req);
        self.change_card("A nickname");
    }

    fn change_card(&mut self, text: &str) {
        let _ = crate::test_host::close_session_proto(&self.host, &mut self.state, CARD, false);
        let mut req = crate::test_host::open_session_req(CARD, RUNTIME_SEED, None, false);
        req.user_id = Some(USER_ID.to_owned());
        let _ = crate::test_host::open_session_proto(&self.host, &mut self.state, &req);
        let mut edit = crate::test_host::apply_session_edit_req(
            CARD,
            crate::test_host::set_text_edit(text),
            tearleads_proto::engine::v1::DocumentSessionCommitMode::Immediate,
        );
        if let Some(
            tearleads_proto::engine::v1::apply_document_session_edit_request::Operation::EditOperation(
                ref mut op,
            ),
        ) = edit.operation
        {
            op.user_id = Some(USER_ID.to_owned());
        }
        let _ = crate::test_host::apply_session_req_res_proto(&self.host, &mut self.state, &edit)
            .unwrap();
    }

    fn save_card(&mut self, text: &str) {
        let _ = self.call(
            "saveDocument",
            json!({
                "localId": CARD,
                "containerId": ROOT_ID,
                "organizationId": ORG_ID,
                "text": text,
            }),
        );
    }

    /// A folder whose name this database does not have yet.
    fn list_folder(&mut self) {
        let _ = call_ok(
            &self.host,
            &mut self.state,
            "upsertContainer",
            &json!({
                "id": FOLDER,
                "organizationId": ORG_ID,
                "parentId": ROOT_ID,
                "effectiveAccessLevel": "admin",
            }),
        );
        mark_container_synced(&self.host, FOLDER, "meta-folder-1");
    }

    fn exec(&self, sql: &str) {
        let mut storage = HostStoragePort::new(&self.host);
        let query = SqlQuery {
            sql: sql.to_owned(),
            bindings: vec![],
        };
        let _ = storage.exec(&query).unwrap();
    }

    /// Rows as an earlier version left them.
    fn forget_salts(&self) {
        self.exec(r#"UPDATE "documents" SET peer_salt = NULL"#);
    }

    /// One of the app's own folders, which has the same id in every database.
    fn set_up_contacts(&mut self, icon: &Value) {
        let mut req = crate::test_host::ensure_system_container_req(
            ROOT_ID,
            ORG_ID,
            "contacts",
            "Contacts",
            RUNTIME_SEED,
            true,
        );
        req.icon = icon.as_str().map(str::to_owned);
        req.user_id = Some(USER_ID.to_owned());
        let _ = crate::test_host::ensure_system_container_proto(&self.host, &mut self.state, &req)
            .unwrap();
    }

    fn rename(&mut self, folder: &str, name: &str) {
        let _ = rename_container_proto(
            &self.host,
            &mut self.state,
            folder,
            name,
            RUNTIME_SEED,
            Some(USER_ID),
        )
        .unwrap();
    }
}

fn number(local_id: &str, salt: Option<&str>) -> u64 {
    derive_record_peer_id(RUNTIME_SEED, Some(USER_ID), local_id, salt).unwrap()
}

/// Two databases one after the other write the record under two numbers, neither of
/// them the one that an earlier version gave it.
fn assert_new_number_each_time(app_kind: &str, local_id: &str, write: fn(&mut Device)) {
    let [first, second] = [11, 12].map(|random| {
        let mut device = device(random);
        write(&mut device);
        let (writers, salt) = device.writers(app_kind, local_id);
        // Every later edit goes on under the number of the first one.
        assert_eq!(writers, [number(local_id, salt.as_deref())]);
        writers
    });
    assert_ne!(first, second);
    assert!(!first.contains(&number(local_id, None)));
}

#[test]
fn a_contact_card_that_is_created_again_gets_another_number() {
    assert_new_number_each_time("documents", CARD, Device::write_card);
}

#[test]
fn a_saved_note_that_is_created_again_gets_another_number() {
    assert_new_number_each_time("documents", CARD, |device| {
        device.save_card("Saved");
        device.save_card("Saved twice");
    });
}

#[test]
fn a_folder_renamed_before_its_name_was_read_gets_one_new_number() {
    assert_new_number_each_time(CONTAINER_METADATA_APP_KIND, FOLDER, |device| {
        device.list_folder();
        device.rename(FOLDER, "Renamed");
        device.rename(FOLDER, "Renamed twice");
        let _ = crate::test_host::set_container_icon_proto(
            &device.host,
            &mut device.state,
            FOLDER,
            Some("lucide:star"),
            RUNTIME_SEED,
            Some(USER_ID),
        );
    });
}

/// The folder gets its icon in a second step, as an older one does.
#[test]
fn a_system_folder_that_is_set_up_again_gets_another_number() {
    let folder = derive_system_container_id(ROOT_ID, "contacts");
    assert_new_number_each_time(CONTAINER_METADATA_APP_KIND, &folder, |device| {
        device.set_up_contacts(&Value::Null);
        device.set_up_contacts(&"lucide:users".into());
        let folder = derive_system_container_id(ROOT_ID, "contacts");
        device.rename(&folder, "Renamed");
    });
}

/// Removing a folder leaves the row of its name document behind.
#[test]
fn a_folder_that_is_created_again_after_its_removal_gets_another_number() {
    let mut device = device(11);
    let folder = derive_system_container_id(ROOT_ID, "contacts");
    let [first, second] = [(); 2].map(|()| {
        device.set_up_contacts(&Value::Null);
        let (writers, salt) = device.writers(CONTAINER_METADATA_APP_KIND, &folder);
        assert_eq!(writers, [number(&folder, salt.as_deref())]);
        // An earlier version raised this when the server had refused the number.
        device.exec(r#"UPDATE "documents" SET recovery_generation = 1"#);
        for table in ["containers", "document_history_checkpoints"] {
            let column = if table == "containers" {
                "id"
            } else {
                "local_id"
            };
            device.exec(&format!(
                r#"DELETE FROM "{table}" WHERE {column} = '{folder}'"#
            ));
        }
        writers
    });
    assert_ne!(first, second);
}

#[test]
fn a_note_from_an_earlier_version_keeps_its_number() {
    let mut device = device(11);
    device.save_card("Written before");
    device.forget_salts();
    let (before, _) = device.writers("documents", CARD);

    device.change_card("Changed now");
    device.save_card("Saved now");

    let (after, salt) = device.writers("documents", CARD);
    assert_eq!(salt, None);
    assert!(after.contains(&number(CARD, None)));
    assert_eq!(after.len(), before.len() + 1);
}

#[test]
fn a_folder_from_an_earlier_version_keeps_its_number() {
    let mut device = device(11);
    let mut req =
        crate::test_host::create_child_req(ROOT_ID, Some(ORG_ID), "Created", RUNTIME_SEED);
    req.user_id = Some(USER_ID.to_owned());
    let folder =
        crate::test_host::create_child_container_proto(&device.host, &mut device.state, &req)
            .unwrap()
            .container
            .unwrap()
            .id;
    device.forget_salts();
    let (before, _) = device.writers(CONTAINER_METADATA_APP_KIND, &folder);

    device.rename(&folder, "Renamed");

    let (after, salt) = device.writers(CONTAINER_METADATA_APP_KIND, &folder);
    assert_eq!(salt, None);
    assert!(after.contains(&number(&folder, None)));
    assert_eq!(after.len(), before.len() + 1);
}
