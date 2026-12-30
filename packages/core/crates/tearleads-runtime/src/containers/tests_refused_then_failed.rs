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
    let shown = move_entry(STUCK, Some("server_rejected"));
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
fn a_move_that_waited_for_a_payment_lands_and_clears_billing_pause_once_paid() {
    let mut device = Device::new();
    let move_path = path("containers", CTR_ID, "move");
    let _ = device.answers.insert(move_path.clone(), 402);
    device.move_folder(CTR_ID, ARCHIVE);
    assert_eq!(device.sync(), [move_path.as_str()]);
    assert_eq!(device.sent_texts, 0);
    let pending = list_pending_writes_proto(&device.host, &mut device.state, None);
    let moved = pending
        .items
        .iter()
        .find(|item| item.remote_id.as_deref() == Some(CTR_ID))
        .expect("billing-paused container move");
    assert_eq!(
        moved.primary_refusal_code.as_deref(),
        Some("billing_paused"),
        "{pending:?}"
    );
    assert_eq!(
        device.note_update_refusal().as_deref(),
        Some("billing_paused")
    );

    let _ = device.answers.insert(move_path.clone(), 200);
    device.host.advance_ms(2_000);
    assert_eq!(device.sync(), [move_path.as_str()]);
    assert!(device.moves().is_empty(), "{:?}", device.moves());
    assert_eq!(device.note_update_refusal(), None);
}
