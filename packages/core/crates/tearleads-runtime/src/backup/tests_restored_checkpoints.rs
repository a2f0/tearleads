//! A backup also says how far the server had got with a folder or a group. Anybody can
//! have written that, and an honest server can be behind it for good. So it stops nothing.

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, PrincipalPolicyPin, advance_access_manifest_checkpoint,
    advance_principal_policy_checkpoint, advance_principal_policy_checkpoint_along,
    get_access_manifest_checkpoint, get_principal_policy_checkpoint,
};
use tearleads_client::repos::incidents::{SecurityIncidentRecord, list_security_incidents};
use tearleads_client::repos::restored_checkpoints::{
    RESTORED_CHECKPOINT_CONTRADICTED, VerifiedState, list_restored_checkpoints,
};

use super::*;
use crate::remote::tests_remote_mutations_fixtures::build_doc_create_ack;

const GROUP: &str = "50000000-0000-4000-8000-0000000000d1";

/// A backup of the user that has the root folder at epoch 99, and a group at version 99.
fn file_that_is_ahead() -> BackupFile {
    let (host, _, _) = device_with_root(Some(ROOT_ID));
    let storage = &mut HostStoragePort::new(&host);
    let later = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: ORG_ID.to_owned(),
        object_id: ROOT_ID.to_owned(),
        epoch: 99,
        manifest_hash: "ab".repeat(32),
        updated_at: NOW.to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(storage, &later).unwrap();
    let hash = "cd".repeat(32);
    let _ = advance_principal_policy_checkpoint(storage, "group", GROUP, ORG_ID, 99, &hash, NOW)
        .unwrap();
    BackupFile::of(&host)
}

/// The epoch of the root folder that this device has verified itself.
fn verified_epoch(host: &NativeCallbackHost) -> Option<i64> {
    let storage = &mut HostStoragePort::new(host);
    let known = get_access_manifest_checkpoint(storage, "container", ORG_ID, ROOT_ID);
    known.unwrap().map(|known| known.epoch)
}

/// What a restored file says about the root folder, and nothing has settled yet.
fn open_claims(host: &NativeCallbackHost) -> usize {
    let storage = &mut HostStoragePort::new(host);
    let open = list_restored_checkpoints(storage, "container", ROOT_ID);
    open.unwrap().len()
}

fn incidents(host: &NativeCallbackHost) -> Vec<SecurityIncidentRecord> {
    list_security_incidents(&mut HostStoragePort::new(host), 100).unwrap()
}

/// Writes a note in the root folder. Whether the app sends it. The server takes it.
fn is_note_sent(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    root: &ContainerFixture,
    id: &str,
) -> bool {
    let mut note = crate::test_host::save_doc_proto_req(
        id,
        RUNTIME_SEED,
        Some(ROOT_ID),
        Some(ORG_ID),
        Some("note"),
        Some("note"),
    );
    note.user_id = Some(USER_ID.to_owned());
    let _ = crate::test_host::save_document_proto(host, state, &note);
    for _ in 0..4 {
        let mut step = replay_step(host, state);
        for _ in 0..12 {
            let Some((request, method, url, sent)) = find_http_effect(&step) else {
                break;
            };
            if method == "POST" && url.ends_with("/documents") {
                // What the engine has verified for the note is stored with the answer.
                let created = build_doc_create_ack(&sent);
                let _ = deliver_http_json(host, state, request, 201, &created);
                return true;
            }
            let known = url.contains("/containers/writer-projections/query");
            let body = projection_batch(ORG_ID, &[root]);
            let status = if known { 200 } else { 404 };
            step = deliver_http_json(host, state, request, status, &body);
        }
    }
    false
}

#[test]
fn a_file_that_is_ahead_of_the_server_does_not_stop_the_sync() {
    let (host, _, actor) = device_with_root(Some(ROOT_ID));
    let [root, _] = folders(&host, &actor);
    let file = file_that_is_ahead();
    // The second time, this device has verified the folder itself.
    for (note, known) in [("note-1", None), ("note-2", Some(1))] {
        file.restore_onto(&host);
        assert_eq!(verified_epoch(&host), known, "{note}");
        assert_eq!(open_claims(&host), 1, "{note}");

        let mut state = start_authed_engine(&host, &actor, true);
        assert!(is_note_sent(&host, &mut state, &root, note), "{note}");
        assert_eq!(verified_epoch(&host), Some(1), "{note}");
        assert_eq!(open_claims(&host), 0, "{note}");
        let [incident] = &incidents(&host)[..] else {
            panic!("{note}: {:?}", incidents(&host));
        };
        assert_eq!(incident.operation, RESTORED_CHECKPOINT_CONTRADICTED);
        assert_eq!(incident.code, "rollback");
        assert_eq!(incident.object_kind, "container");
        assert_eq!(incident.object_id.as_deref(), Some(ROOT_ID));
    }
}

#[test]
fn a_group_that_a_file_has_ahead_is_read_from_its_first_state() {
    let (host, _, _) = device_with_root(Some(ROOT_ID));
    file_that_is_ahead().restore_onto(&host);
    let storage = &mut HostStoragePort::new(&host);
    let hash = "ef".repeat(32);
    let first = VerifiedState {
        object_kind: "group",
        object_id: GROUP,
        organization_id: ORG_ID,
        position: 1,
        hash: &hash,
        is_newest: true,
        now_iso: NOW,
    };
    let _ = advance_principal_policy_checkpoint_along(storage, &first, &|_| None).unwrap();
    let known = get_principal_policy_checkpoint(storage, "group", GROUP).unwrap();
    assert!(matches!(
        known.unwrap().pin,
        PrincipalPolicyPin::Pinned { version: 1, .. }
    ));
    let found = incidents(&host);
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0].operation, RESTORED_CHECKPOINT_CONTRADICTED);
    assert_eq!(found[0].object_kind, "principal");
}

#[test]
fn a_new_backup_says_only_what_this_device_has_verified() {
    let (host, _, _) = device_with_root(Some(ROOT_ID));
    file_that_is_ahead().restore_onto(&host);
    let file = BackupFile::of(&host);
    for table in &file.tables {
        assert_ne!(table.name, "restored_checkpoints");
        if table.name.ends_with("_checkpoints") {
            assert!(table.rows.is_empty(), "{}: {:?}", table.name, table.rows);
        }
    }
}
