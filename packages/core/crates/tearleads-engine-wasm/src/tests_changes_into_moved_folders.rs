//! What the user puts into a folder whose own move is not settled waits for that move.
//! On the server the folder is still in its old place, whose members could read it.

use tearleads_client::ports::SqlValue;
use tearleads_client::repos::intent_ops::delete_local_intent_by_lane_subject;
use tearleads_client::repos::intents::LocalIntentLane;

use super::*;
use crate::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};
use crate::sync_intent_lanes::ReplayWorkItem;
use crate::tests_query_ops::exec_sql;

const INNER: &str = "20000000-0000-4000-8000-000000000079";

impl Device {
    /// The note in Shared, and two more folders beside it.
    fn with_outer_and_inner() -> Self {
        let mut device = Self::new();
        let (host, state) = (&device.host, &mut device.state);
        upsert_synced_ctr(host, state, OUTER, Some(ROOT_ID), "Outer", None);
        upsert_synced_ctr(host, state, INNER, Some(ROOT_ID), "Inner", None);
        let _ = device.sync();
        device
    }

    fn create_folder_in(&mut self, parent_id: &str) -> String {
        let folder = json!({
            "parentId": parent_id, "organizationId": ORG_ID, "name": "New",
            "runtimePeerSeed": RUNTIME_SEED,
        });
        let created = self.call("createChildContainer", &folder);
        created["container"]["id"].as_str().unwrap().to_owned()
    }

    /// The change that is sent next, as "what" and "where to".
    fn next_change(&self) -> Option<(LocalIntentLane, String, String)> {
        let sync = self.state.sync.as_ref().unwrap();
        match select_next_eligible_intent(sync, &self.host).unwrap() {
            SelectedIntent::Run(work) => match *work {
                ReplayWorkItem::Intent(intent) => {
                    Some((intent.lane, intent.subject_id, intent.target_container_id))
                }
                other => panic!("{other:?}"),
            },
            SelectedIntent::None => None,
            _ => panic!("nothing else is waited for"),
        }
    }

    /// The server takes one change after the other.
    fn changes_in_order(&self) -> Vec<(String, String)> {
        let mut order = Vec::new();
        while let Some((lane, subject, target)) = self.next_change() {
            let mut storage = HostStoragePort::new(&self.host);
            assert!(delete_local_intent_by_lane_subject(&mut storage, lane, &subject).unwrap());
            order.push((subject, target));
        }
        order
    }

    /// The reasons that Outgoing shows at folder changes and note moves.
    fn reasons_of_changes(&mut self) -> Vec<(String, Value)> {
        let pending = self.call("listPendingWrites", &json!({}));
        let entries = pending["localIntents"].as_array().unwrap().iter();
        entries
            .map(|entry| {
                let subject = entry["subjectId"].as_str().unwrap().to_owned();
                (subject, entry["failureCode"].clone())
            })
            .collect()
    }
}

fn pairs(expected: &[(&str, &str)]) -> Vec<(String, String)> {
    let owned = |(what, to): &(&str, &str)| ((*what).to_owned(), (*to).to_owned());
    expected.iter().map(owned).collect()
}

/// Three folders are put into each other, and a new folder and a note into the last.
fn device_with_three_levels() -> (Device, String) {
    let mut device = Device::with_outer_and_inner();
    device.move_folder_to(OUTER, ARCHIVE);
    device.move_folder_to(CTR_ID, OUTER);
    device.move_folder_to(INNER, CTR_ID);
    let new = device.create_folder_in(INNER);
    device.move_note(CTR_ID, INNER);
    (device, new)
}

#[test]
fn folders_are_moved_from_the_top_down_before_anything_is_put_into_them() {
    let (device, new) = device_with_three_levels();
    let order = device.changes_in_order();
    let expected = [
        (OUTER, ARCHIVE),
        (CTR_ID, OUTER),
        (INNER, CTR_ID),
        (new.as_str(), INNER),
        (DOC_ID, INNER),
    ];
    assert_eq!(order, pairs(&expected));
}

#[test]
fn all_behind_a_refused_folder_move_waits_until_it_is_cancelled() {
    let (mut device, new) = device_with_three_levels();
    device.refusal = 403;
    assert_eq!(device.sync(), ["move"]);
    device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    assert!(device.sync().is_empty());
    assert_eq!(device.next_change(), None);

    let reasons = device.reasons_of_changes();
    assert_eq!(reasons.len(), 5, "{reasons:?}");
    for (subject, reason) in reasons {
        let expected = if subject == OUTER {
            "move_access_denied"
        } else {
            "folder_move_refused"
        };
        assert_eq!(reason, expected, "{subject}");
    }

    // An entry that the server has denied does not wait for the folder.
    let set_status = |device: &Device, status: &str| {
        let sql = r#"UPDATE "local_intents" SET sync_status = ?1 WHERE subject_id = ?2"#;
        let values = [status, DOC_ID].map(|value| SqlValue::Text(value.to_owned()));
        exec_sql(&device.host, sql, values.to_vec());
    };
    set_status(&device, "denied");
    let denied = (DOC_ID.to_owned(), Value::Null);
    let shown = device.reasons_of_changes();
    assert!(shown.contains(&denied), "{shown:?}");
    set_status(&device, "pending");

    device.cancel_move_of(OUTER);
    for (subject, reason) in device.reasons_of_changes() {
        assert_eq!(reason, Value::Null, "{subject}");
    }
    let expected = [
        (CTR_ID, OUTER),
        (INNER, CTR_ID),
        (new.as_str(), INNER),
        (DOC_ID, INNER),
    ];
    assert_eq!(device.changes_in_order(), pairs(&expected));
}

#[test]
fn a_new_folder_goes_out_in_the_step_after_the_refused_move_is_cancelled() {
    let mut device = Device::new();
    let _ = device.sync();
    device.refusal = 403;
    device.move_folder();
    let _ = device.create_folder_in(CTR_ID);
    assert_eq!(device.sync(), ["move"]);

    device.cancel_move_of(CTR_ID);
    assert_eq!(device.sync(), ["create folder"]);
}

#[test]
fn a_waiting_move_holds_nothing_that_leaves_its_folder() {
    let mut device = Device::with_outer_and_inner();
    device.put_folder_into_outer();
    device.move_folder_to(OUTER, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);

    // Out of the folder that is being moved.
    device.move_folder_to(CTR_ID, ROOT_ID);
    device.move_note(CTR_ID, INNER);
    let order = device.changes_in_order();
    let expected = [(OUTER, ARCHIVE), (CTR_ID, ROOT_ID), (DOC_ID, INNER)];
    assert_eq!(order, pairs(&expected));
}

#[test]
fn a_note_gets_a_second_folder_while_the_first_one_waits() {
    let mut device = Device::with_outer_and_inner();
    device.refusal = 403;
    device.move_folder();
    assert_eq!(device.sync(), ["move"]);
    let added = json!({ "localId": NOTE, "addContainerIds": [INNER] });
    assert_eq!(
        device.call("relinkDocument", &added)["intentEnqueued"],
        true
    );

    let (lane, subject, _) = device.next_change().unwrap();
    assert_eq!(lane, LocalIntentLane::DocumentPlacement);
    assert_eq!(subject, DOC_ID);
    let reasons = device.reasons_of_changes();
    assert!(
        reasons.contains(&(DOC_ID.to_owned(), Value::Null)),
        "{reasons:?}"
    );
}
