//! A new folder that waits for the listing of its parent, while a note is tried again.

use super::*;
use crate::sync::intents::tests_intent_replay_extra::empty_parent_pages;
use crate::sync::tests_live_sync::RUNTIME_SEED;

/// Another device could have created the folder already, so its parent is listed first.
fn create_folder_after_a_listing(device: &mut Device) -> String {
    let folder = json!({
        "parentId": ROOT_ID, "organizationId": ORG_ID, "name": "Folder",
        "awaitParentListing": true, "runtimePeerSeed": RUNTIME_SEED,
    });
    let created = call_ok(
        &device.host,
        &mut device.state,
        "createChildContainer",
        &folder,
    );
    created["container"]["id"].as_str().unwrap().to_owned()
}

#[test]
fn an_empty_listing_sends_the_folder_after_the_failed_note_went_out() {
    let mut device = Device::new();
    device.write_note(FIRST);
    let sent = device.next_try();
    device.fail(&sent);
    let folder = create_folder_after_a_listing(&mut device);

    // The listing is answered last, however early it is asked for.
    let mut listing = None;
    let mut note_went_out = false;
    let mut requests = Vec::new();
    let mut asked = Vec::new();
    for _ in 0..400 {
        // One step can ask for several things.
        let effects = device.step["effects"].take();
        for effect in effects.as_array().into_iter().flatten() {
            requests.extend(find_http_effect(&json!({ "effects": [effect] })));
        }
        if let Some((request_id, _, url, body)) = requests.pop() {
            asked.push(url.clone());
            if url.contains("/containers/parent-lanes/query") {
                listing = Some((request_id, body));
            } else if url.contains("/containers/writer-projections/query") {
                let batch = wrap_container_projection_batch(&device.root, ROOT_ID);
                device.answer(request_id, 200, &batch);
            } else if url.ends_with("/documents") {
                note_went_out = true;
                device.answer(request_id, 200, &build_doc_create_ack(&body));
            } else if url.ends_with("/containers/with-metadata-document") {
                assert!(note_went_out);
                assert_eq!(body["container"]["event"]["objectId"], folder, "{body}");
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
    let queue = device.queue().items;
    panic!("the folder is never sent: {asked:?} {queue:?}");
}
