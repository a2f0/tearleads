//! Changes that the server refused, or that wait in a lane of their own, and that then meet
//! an error that others could meet too.

use super::*;

/// Lets the device sync, with a minute between, until it has sent `count` changes.
fn changes_sent(device: &mut Device, count: usize) -> Vec<String> {
    let mut sent = device.sync();
    for _ in 0..60 {
        if sent.len() >= count {
            break;
        }
        device.host.advance_ms(60_000);
        sent.extend(device.sync());
    }
    sent
}

#[test]
fn a_refused_move_that_now_fails_takes_turns_with_the_others() {
    let mut device = Device::new();
    let [refused, other] = [STUCK, OTHER].map(|id| path("containers", id, "move"));
    let _ = device.answers.insert(refused.clone(), 409);
    device.move_folder(STUCK, ARCHIVE);
    let _ = device.sync();
    let shown = [json!(STUCK), json!("pending"), json!("server_rejected")];
    assert_eq!(device.moves(), std::slice::from_ref(&shown));

    for change in [&refused, &other] {
        let _ = device.answers.insert(change.clone(), 500);
    }
    device.move_folder(OTHER, ARCHIVE);
    let sent = changes_sent(&mut device, 6);
    let in_turns = [&other, &refused, &other, &refused, &other, &refused];
    assert_eq!(sent.iter().collect::<Vec<_>>(), in_turns);
    // What the server said about the move itself is still shown.
    assert!(device.moves().contains(&shown), "{:?}", device.moves());
}

#[test]
fn the_write_queue_is_read_again_after_the_text_of_a_note_failed() {
    let mut device = Device::new();
    assert_eq!(device.sync(), [""; 0]);
    assert_eq!(device.sent_texts, 1);
    let queue = "sync-queues".to_owned();
    assert!(
        device.invalidated.contains(&queue),
        "{:?}",
        device.invalidated
    );
}

#[cfg(feature = "billing")]
#[test]
fn a_move_that_waited_for_a_payment_lands_and_releases_held_work_once_paid() {
    let mut device = Device::new();
    let move_path = path("containers", CTR_ID, "move");
    let _ = device.answers.insert(move_path.clone(), 402);
    device.move_folder(CTR_ID, ARCHIVE);
    assert_eq!(device.sync(), [move_path.as_str()]);
    assert_eq!(device.sent_texts, 0);
    let pending = device.call("listPendingWrites", &json!({}));
    assert_eq!(
        pending["localIntents"][0]["failureCode"], "billing_paused",
        "{pending}"
    );
    let held = pending["queuedUpdates"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["localId"] == NOTE)
        .unwrap();
    assert_eq!(held["syncFailureCode"], "billing_paused", "{pending}");

    let _ = device.answers.insert(move_path.clone(), 200);
    device.host.advance_ms(2_000);
    assert_eq!(device.sync(), [move_path.as_str()]);
    assert!(device.moves().is_empty(), "{:?}", device.moves());
    let pending_after = device.call("listPendingWrites", &json!({}));
    let held_after = pending_after["queuedUpdates"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["localId"] == NOTE)
        .unwrap();
    assert_eq!(
        held_after["syncFailureCode"],
        Value::Null,
        "{pending_after}"
    );
    // Once the move has landed, the waiting note is no longer held by the move
    // (a subsequent sync step reads the note's projection instead of blocking on the move).
    device.host.advance_ms(60_000);
    let _ = device.sync();
    assert_eq!(
        device.call("listPendingWrites", &json!({}))["queuedUpdates"][0]["syncFailureCode"],
        Value::Null,
    );
}
