//! A note whose move the server refuses for good is shown in its old folder again. What
//! its user wrote for the new place waits until the user ends the refused move.

use super::*;

impl Device {
    fn first_pending_note_intent(&mut self) -> tearleads_client::repos::intents::LocalIntentRecord {
        let pending = list_pending_writes_proto(&self.host, &mut self.state, None);
        assert!(
            pending.items.iter().any(|item| item.local_id == NOTE),
            "{pending:?}"
        );
        let only = json!([NOTE, DOC_ID]).to_string();
        tearleads_client::repos::intents::list_unsynced_local_intents(
            &mut HostStoragePort::new(&self.host),
            16,
            Some(&only),
        )
        .unwrap()
        .remove(0)
    }

    fn with_refused_note_move(write: impl FnOnce(&mut Self)) -> Self {
        let mut device = Self::new();
        let _ = device.sync();
        device.refusal = 403;
        device.move_note(CTR_ID, ARCHIVE);
        write(&mut device);
        let asked = device.sync();
        assert_eq!(asked.first(), Some(&"move"), "{asked:?}");
        assert!(!asked.contains(&"send"), "{asked:?}");
        let entry = device.first_pending_note_intent();
        assert!(
            matches!(
                &entry.hold,
                tearleads_client::repos::intents::LocalIntentHold::Held { kind, .. }
                    if kind == "placement_reconciled"
            ),
            "{entry:?}"
        );
        device
    }

    /// "Cancel move" in the app.
    fn end_refused_move(&mut self) {
        let ended = crate::test_host::relink_document_proto(
            &self.host,
            &mut self.state,
            &crate::test_host::relink_req(NOTE),
        )
        .unwrap();
        assert!(ended.changed, "{ended:?}");
        assert!(!ended.intent_enqueued, "{ended:?}");
    }
}

#[test]
fn text_for_a_refused_place_waits_until_the_user_ends_the_move() {
    for is_restarted in [false, true] {
        let mut device = Device::with_refused_note_move(|device| device.edit("private"));
        device.edit("private, corrected");
        assert_eq!(device.sync(), ["read"]);
        if is_restarted {
            device.state = start_authed_engine(&device.host, &device.actor, true);
            let asked = device.sync();
            assert!(!asked.contains(&"send"), "{asked:?}");
        }
        assert!(device.has_unsent_edits(), "{is_restarted}");

        device.end_refused_move();
        let asked = device.sync();
        assert!(asked.contains(&"send"), "{is_restarted}: {asked:?}");
        assert!(!device.has_unsent_edits(), "{is_restarted}");
    }
}

#[test]
fn text_goes_out_while_a_second_folder_waits_or_was_refused() {
    // Without a read before, the refusal parks without a signed state; the note's
    // pass still sends on its first try (never reading first) and then reconciles.
    for (refusal, was_read) in [(403, true), (403, false), (503, true)] {
        let mut device = Device::new();
        if was_read {
            let _ = device.sync();
        }
        device.refusal = refusal;
        device.refuse_note_read = !was_read;
        let second = crate::test_host::relink_links_req(NOTE, &[ARCHIVE], &[]);
        assert!(
            crate::test_host::relink_document_proto(&device.host, &mut device.state, &second)
                .unwrap()
                .changed
        );
        device.edit("for the readers of both");
        let asked = device.sync();
        let case = format!("{refusal} {was_read} {asked:?}");
        assert_eq!(asked, ["move", "send"], "{case}");
        let entry = device.first_pending_note_intent();
        assert_eq!(entry.intent_type, "document.link", "{entry:?}");
        let is_put_back = matches!(
            &entry.hold,
            tearleads_client::repos::intents::LocalIntentHold::Held { kind, .. }
                if kind == "placement_reconciled"
        );
        assert_eq!(is_put_back, refusal == 403, "{case} {entry:?}");
        assert!(!device.has_unsent_edits(), "{case}");
    }
}

#[test]
fn a_file_for_a_refused_place_waits_until_the_user_ends_the_move() {
    let mut device = Device::with_refused_note_move(|_| {});
    let _ = seed_pending_attachment_doc(&device.host, &mut device.state, NOTE, b"secret", "file-1");
    let asked = device.sync();
    assert!(!asked.contains(&"send"), "{asked:?}");
    assert!(!asked.contains(&"upload file"), "{asked:?}");

    device.end_refused_move();
    let asked = device.sync();
    assert!(asked.contains(&"upload file"), "{asked:?}");
}
