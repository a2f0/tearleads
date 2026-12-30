//! Only others can renew the folder above, whose key opens everything below it. Until they
//! have, nothing new is sent there, and what a user has made stays on this device.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::sync::attention::SyncRefusalCode;

use crate::admin::tests::admin_group_commit_fixtures::SIGNED_AT;
use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_test_helpers::SplitMixRng;

use crate::sync::SyncError;
use crate::sync::folders::folder_key_currency::fixture::devices_of;
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::repair::step_left_out_folder_attach_tests::{
    files_to_send, sync_the_file, with_a_file,
};
use crate::sync::steps::repair::step_left_out_folder_fixtures::{FOLDER, LeftOut, keep};
use crate::sync::steps::repair::step_left_out_folder_path_tests::{ABOVE, Need, nested, write};
use crate::sync::steps::step_machine_repair_tests::seed_queued_doc;
use crate::sync::transport::coordinator::classify_sync_error;

/// Sends what the user has made. `name` is the last part of the path that it goes to.
fn send(left_out: &mut LeftOut, name: &str) -> Result<(), SyncError> {
    match name {
        "sync" => {
            let (id, _) = left_out.document(&left_out.old);
            let mut machine = DocumentSyncStepMachine::new("documents", "local-1", &id);
            let sent = left_out.run_machine(|deps, incoming| machine.step(deps, incoming));
            sent.map(drop)
        }
        "multipart" => sync_the_file(left_out),
        _ => write(left_out, Need::NewDocument),
    }
}

/// The edits and files that still have to be sent.
fn waiting(left_out: &mut LeftOut) -> usize {
    let storage = &mut left_out.team.here.storage;
    let edits = list_queued_history_updates(storage, "documents", "local-1").unwrap();
    edits.len() + files_to_send(left_out)
}

#[test]
fn nothing_new_is_sent_until_others_have_renewed_the_folder_above() {
    for (name, stored) in [("sync", 1), ("multipart", 1), ("documents", 0)] {
        let mut left_out = nested(&[ABOVE], None);
        // The folder is shared on its own as well, so the server would take what is sent.
        let carol = left_out.team.here.carol.actor();
        let rng = &mut SplitMixRng(9);
        let alice = &left_out.team.alice;
        let (folder, _) = share_container_at(rng, &left_out.old, alice, &carol, "read", SIGNED_AT);
        let devices = devices_of(&carol);
        left_out.team.lane.register_user_target(carol.target);
        let _ = left_out
            .team
            .lane
            .trusted_chain_histories
            .insert(devices.user_id.clone(), devices);
        left_out.old = folder.clone();
        let mut everything = left_out.folders.borrow().clone();
        keep(&mut everything, &folder);
        *left_out.folders.borrow_mut() = vec![folder];
        match name {
            "sync" => {
                let (id, _) = left_out.document(&left_out.old);
                let update_id = "11111111-2222-4333-8444-555555555501";
                seed_queued_doc(&mut left_out.team.here.storage, "local-1", &id, update_id);
            }
            "multipart" => with_a_file(&mut left_out, None),
            _ => {}
        }

        let refused = send(&mut left_out, name).unwrap_err();
        assert!(
            matches!(&refused, SyncError::ContainerKekRepairInaccessible { container_id } if container_id == ABOVE),
            "{name}: {refused:?}"
        );
        // The user reads why it waits.
        let reason = classify_sync_error(&refused);
        assert_eq!(reason, Some(SyncRefusalCode::AncestorRepairInaccessible));
        assert!(left_out.writes().is_empty(), "{name}");
        assert_eq!(waiting(&mut left_out), stored, "{name}");

        let above = everything.iter().find(|it| it["containerId"] == ABOVE);
        let renewed = left_out.team.renewed(above.unwrap());
        keep(&mut everything, &renewed);
        *left_out.folders.borrow_mut() = everything.split_off(everything.len() - 1);
        let ended = send(&mut left_out, name);
        let names: Vec<&str> = left_out.writes().iter().map(|(name, _)| *name).collect();
        assert_eq!(names, ["rekey", name], "{ended:?}");
        assert!(ended.is_err(), "the server takes none");
        assert_eq!(left_out.renewed(), [FOLDER]);
        assert_eq!(left_out.team.opened_by_bob(&left_out.requests), 0, "{name}");
    }
}
