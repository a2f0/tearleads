//! Multi-organization starvation resistance, lane-failure gating, and signer-warmup refusals.

use std::collections::BTreeSet;

use tearleads_client::repos::org_ops::write_org_sync_pause_change;

use super::*;

const EARLIER_ORG: &str = "00000000-2222-4333-8444-555555555555";

fn plant_earlier_org_head(device: &Device) {
    let planted = AccessManifestCheckpoint {
        object_kind: "document".to_owned(),
        organization_id: EARLIER_ORG.to_owned(),
        object_id: DOC_ID.to_owned(),
        epoch: 1,
        manifest_hash: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
            .to_owned(),
        updated_at: NOW.to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut device.storage(), &planted).unwrap();
}

/// An earlier-sorting fake organization that returns 404, 403, or 503 cannot starve
/// checking the user's real organization for the same document.
#[test]
fn an_unsettled_earlier_organization_does_not_starve_the_users_organization() {
    for response in [
        (404, json!({ "error": "no policy" })),
        (403, json!({ "code": "forbidden", "error": "no" })),
        (503, json!({ "error": "busy" })),
    ] {
        let mut device = Device::with_synced_note();
        device.record_deletion(FOREIGN_ORG, false);
        plant_earlier_org_head(&device);
        let _ = device
            .extra_policies
            .insert(EARLIER_ORG.to_owned(), response);

        device.start_and_serve();
        assert_eq!(device.checks(), 2, "{:?}", device.paths());
        assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
        assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
        assert_eq!(device.full_listings(), 1);
        let told = ("organization.accepted".to_owned(), Some(foreign()), 1);
        assert!(
            device.incidents().contains(&told),
            "{:?}",
            device.incidents()
        );
    }
}

/// A paused earlier-sorting organization is skipped so the user's unpaused organization
/// still recovers in the same run without asking the paused one.
#[test]
fn a_paused_earlier_organization_does_not_starve_the_users_organization() {
    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, false);
    plant_earlier_org_head(&device);
    let paused = BTreeSet::from([EARLIER_ORG.to_owned()]);
    write_org_sync_pause_change(
        &mut device.storage(),
        &paused,
        &[EARLIER_ORG.to_owned()],
        &[],
    )
    .unwrap();

    device.start_and_serve();
    assert_eq!(device.checks(), 1, "{:?}", device.paths());
    assert!(
        !device.paths().iter().any(|path| path.contains(EARLIER_ORG)),
        "{:?}",
        device.paths()
    );
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(device.shown_in().as_deref(), Some(CTR_ID));
    assert_eq!(device.full_listings(), 1);
}

/// When a full-rescan document lane ends with a per-lane failure (`applied: false`),
/// outbound edits stay held until a listing actually applies and restores links.
#[test]
fn a_failed_full_rescan_lane_does_not_enqueue_outbound_syncs() {
    let mut device = Device::with_synced_note();
    device.edit_offline();
    device.record_deletion(FOREIGN_ORG, true);
    device.advertised_update_count = 0;
    device.fail_doc_lane = true;

    device.start_and_serve();
    assert_eq!(device.deleted_in(), None, "{:?}", device.paths());
    assert_eq!(device.shown_in(), None, "{:?}", device.paths());
    assert_eq!(device.queued(), 1, "{:?}", device.paths());
    assert!(device.sent_updates().is_empty(), "{:?}", device.paths());
}

/// A keying refusal while warming the policy's signer device chain still records a
/// security incident against the organization being checked.
#[test]
fn a_tampered_signer_device_chain_during_founder_read_records_an_incident() {
    let mut device = Device::with_synced_note();
    device.record_deletion(FOREIGN_ORG, false);
    device.policy.1 = policy_of(ORG_ID, &device.stranger);
    device.tamper_stranger_devices = true;

    device.start_and_serve();
    assert_eq!(device.deleted_in(), Some(foreign()), "{:?}", device.paths());
    let expected = (
        "principal.policy.recover".to_owned(),
        Some(ORG_ID.to_owned()),
        1,
    );
    assert_eq!(device.incidents(), [expected]);
}
