#![allow(clippy::unwrap_used, clippy::expect_used)]

use crate::admin::shared_org_rotation::KeyLookState;
use crate::admin::tests::admin_key_look_facts_tests::{Install, NOW_MS};

#[test]
fn hinted_user_key_epoch_wakes_key_look_with_stale_directory_and_bounds_forged_hints() {
    let mut install = Install::new(&["alice", "bob"], &["alice"]);

    // First look settles; immediate re-check is NotDue while directory stays stale.
    install.look(NOW_MS);
    assert_eq!(install.begin(NOW_MS + 1_000), None);

    // A realtime `user_key_epoch_changed` hint wakes a look immediately even though
    // `organization_read_model_directory_users` still lists Bob at epoch 1.
    install.session.note_hinted_user_key_epoch("bob", 2);
    let hinted = install
        .begin(NOW_MS + 2_000)
        .expect("hinted epoch must wake key look");
    assert!(hinted.reasons.contains("bob:named:2"));
    install.record(hinted, &KeyLookState::Finished, NOW_MS + 2_000);

    // Once that look finishes (including for a forged epoch where Bob did not rotate),
    // the same hinted number does not wake a second look.
    assert_eq!(install.begin(NOW_MS + 3_000), None);

    // A higher hinted epoch wakes one fresh verified look; clearing hints suppresses
    // an unlooked hint on disconnect/logout.
    install.session.note_hinted_user_key_epoch("bob", 99);
    let forged = install
        .begin(NOW_MS + 4_000)
        .expect("higher hinted epoch wakes one verified look");
    assert!(forged.reasons.contains("bob:named:99"));
    install.record(forged, &KeyLookState::Finished, NOW_MS + 4_000);
    assert_eq!(install.begin(NOW_MS + 5_000), None);

    install.session.note_hinted_user_key_epoch("bob", 100);
    install.session.clear_hinted_user_key_epochs();
    assert_eq!(install.begin(NOW_MS + 6_000), None);
}
