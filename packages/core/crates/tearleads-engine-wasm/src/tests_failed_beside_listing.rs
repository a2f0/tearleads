//! A new folder that waits for the listing of its parent, while a note is tried again.

use super::*;
use crate::tests_intent_replay_extra::empty_parent_pages;
use crate::tests_live_sync::RUNTIME_SEED;

/// What creates the built-in folder on another device could have come first.
fn create_contacts_after_a_listing(device: &mut Device) -> String {
    let mut folder = json!({
        "parentId": ROOT_ID, "organizationId": ORG_ID, "systemSlot": "contacts",
        "name": "Contacts", "deferRemoteSync": true, "runtimePeerSeed": RUNTIME_SEED,
    });
    let (host, state) = (&device.host, &mut device.state);
    let created = call_ok(host, state, "ensureSystemContainer", &folder);
    for (field, value) in [
        ("deferRemoteSync", false),
        ("promoteLocalOnly", true),
        ("awaitParentListing", true),
    ] {
        folder[field] = json!(value);
    }
    let promoted = call_ok(host, state, "ensureSystemContainer", &folder);
    assert_eq!(promoted["intentEnqueued"], true);
    created["container"]["id"].as_str().unwrap().to_owned()
}

#[test]
fn an_empty_listing_sends_the_folder_after_the_failed_note_went_out() {
    let mut device = Device::new();
    device.write_note(FIRST);
    let sent = device.next_try();
    device.fail(&sent);
    let contacts = create_contacts_after_a_listing(&mut device);

    // The listing is answered last, however early it is asked for.
    let mut listing = None;
    let mut note_went_out = false;
    for _ in 0..400 {
        if let Some((request_id, _, url, body)) = find_http_effect(&device.step) {
            if url.contains("/containers/parent-lanes/query") {
                listing = Some((request_id, body));
                device.step = json!({});
            } else if url.contains("/containers/writer-projections/query") {
                let batch = wrap_container_projection_batch(&device.root, ROOT_ID);
                device.answer(request_id, 200, &batch);
            } else if url.ends_with("/documents") {
                note_went_out = true;
                device.answer(request_id, 200, &build_doc_create_ack(&body));
            } else if url.ends_with("/containers/with-metadata-document") {
                assert!(note_went_out);
                assert_eq!(body["container"]["event"]["objectId"], contacts, "{body}");
                return;
            } else {
                device.answer(request_id, 503, &json!({ "error": "not now" }));
            }
        } else if note_went_out && let Some((request_id, body)) = listing.take() {
            device.answer(request_id, 200, &empty_parent_pages(&body));
        } else {
            device.host.advance_ms(500);
            device.step = call_ok(&device.host, &mut device.state, "syncStep", &json!({}));
        }
    }
    panic!("the folder is never sent");
}
