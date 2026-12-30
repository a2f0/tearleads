//! A file whose signer this device refuses does not stop the recovery.

use tearleads_client::repos::identity_pins::get_effective_user_identity_pin;

use super::unused_tests::{BLOB, restore};
use super::*;
use crate::sync::tests::sync_device_chain_tests::pin_fixture_root_identity;
use crate::sync::trust::held_people_fixtures::{has_seen_other_devices, two_danas};

/// The server offers two copies of a file, and says that Dana stored the newer one. This
/// device has seen other devices of hers than the server shows.
#[test]
fn a_second_history_of_the_signer_is_recorded_and_the_next_copy_is_taken() {
    const FILE: &[u8] = b"the file that is missing";
    const HERS: &str = "55555555-5555-4555-8555-555555555501";
    let [dana, _] = two_danas("org-1");
    let mut h = RecoveryHarness::new(0x64);
    pin_fixture_root_identity(&mut h.db, &dana.who);
    has_seen_other_devices(&mut h.db, dana.id());
    let detached_at = "2026-04-07T00:00:02.000000Z";
    let (mut hers, _, _) = h.make_candidate(HERS, "bind-1", "slot-1", FILE, detached_at);
    hers["writeHeader"]["writerUserId"] = json!(dana.id());
    let detached_at = "2026-04-07T00:00:01.000000Z";
    let (ours, file, _) = h.make_candidate(BLOB, "bind-2", "slot-1", FILE, detached_at);
    h.person = Some(dana);

    let source = restore(&mut h, FILE, &json!({ "attachments": [hers, ours] }), &file);

    assert_eq!(source, "Remote");
    let incidents = list_security_incidents(&mut h.db, 10).unwrap();
    let told = Vec::from_iter(
        incidents
            .iter()
            .map(|it| (&*it.code, it.object_id.as_deref())),
    );
    assert_eq!(told, [("equivocation", Some(HERS))]);
}

/// The server lists a detached candidate signed by a stranger whom the document's folders
/// do not vouch for. Recovery skips it, records a `hash_mismatch` incident, and never pins
/// the stranger's served identity.
#[test]
fn an_unvouched_stranger_candidate_is_skipped_without_pinning() {
    const FILE: &[u8] = b"the file that is missing";
    const STRANGER_BLOB: &str = "55555555-5555-4555-8555-555555555502";
    let [dana, _] = two_danas("org-1");
    let dana_id = dana.id().to_owned();
    let mut h = RecoveryHarness::new(0x65);
    let detached_at = "2026-04-07T00:00:02.000000Z";
    let (mut bogus, _, _) = h.make_candidate(STRANGER_BLOB, "bind-1", "slot-1", FILE, detached_at);
    bogus["writeHeader"]["writerUserId"] = json!(dana_id);
    let detached_at = "2026-04-07T00:00:01.000000Z";
    let (ours, file, _) = h.make_candidate(BLOB, "bind-2", "slot-1", FILE, detached_at);
    h.person = Some(dana);

    let source = restore(
        &mut h,
        FILE,
        &json!({ "attachments": [bogus, ours] }),
        &file,
    );

    assert_eq!(source, "Remote");
    assert!(
        get_effective_user_identity_pin(&mut h.db, ORIGIN, Some("org-1"), &dana_id)
            .unwrap()
            .is_none(),
        "unvouched recovery candidate signer must never be pinned"
    );
    let incidents = list_security_incidents(&mut h.db, 10).unwrap();
    let told = Vec::from_iter(
        incidents
            .iter()
            .map(|it| (&*it.code, it.object_id.as_deref())),
    );
    assert_eq!(told, [("hash_mismatch", Some(STRANGER_BLOB))]);
}
