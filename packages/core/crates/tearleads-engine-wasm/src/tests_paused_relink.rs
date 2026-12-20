//! A note moved while its organization is paused waits on this device.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::document_runtime::IntentLinkOperation;

use crate::tests_intent_replay_holds::{placement_intent_targets, setup_placement_doc_and_folders};
use crate::tests_live_sync::ORG_ID;
use crate::tests_live_sync_fixtures::{call_ok, find_http_effect};

#[test]
fn a_move_is_sent_only_after_its_organization_is_resumed() {
    let [from, to] = ["81", "82"].map(|end| format!("20000000-0000-4000-8000-0000000000{end}"));
    let doc_id = "30000000-0000-4000-8000-000000000081";
    let (host, mut state, _, _) = setup_placement_doc_and_folders(
        &[(&from, "From"), (&to, "To")],
        doc_id,
        &from,
        &json!({ "localId": "doc-pl", "addContainerIds": [to] }),
        &to,
        "30000000-0000-4000-8000-000000000089",
    );
    let pause = json!({ "organizationId": ORG_ID, "paused": true });
    let _ = call_ok(&host, &mut state, "setOrgSyncPause", &pause);
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    if let Some((_, _, url, _)) = find_http_effect(&step) {
        assert!(!url.contains("/documents/"), "{url}");
    }
    let wanted = (IntentLinkOperation::Link, to);
    assert!(placement_intent_targets(&host, doc_id).contains(&wanted));

    let resume = json!({ "organizationId": ORG_ID, "paused": false });
    let _ = call_ok(&host, &mut state, "setOrgSyncPause", &resume);
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (_, _, url, _) = find_http_effect(&step).expect("the move goes on");
    assert!(url.contains("/documents/writer-projections/query"), "{url}");
}
