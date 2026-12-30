use super::apply_server_hint_message;
use crate::sync::transport::realtime_interest::{RealtimeEffects, RealtimeOutcomeKind};
use crate::sync::transport::ws_codec::{WsServerMessage, parse_ws_server_message};

#[test]
fn parses_valid_user_key_epoch_changed_and_rejects_malformed_frames() {
    assert_eq!(
        parse_ws_server_message(
            r#"{"type":"user_key_epoch_changed","userId":"user-bob","keyEpoch":2}"#
        )
        .unwrap(),
        WsServerMessage::UserKeyEpochChanged {
            user_id: "user-bob".to_owned(),
            key_epoch: 2,
        }
    );
    for bad in [
        r#"{"type":"user_key_epoch_changed","userId":"user-bob","keyEpoch":0}"#,
        r#"{"type":"user_key_epoch_changed","userId":"user-bob","keyEpoch":-1}"#,
        r#"{"type":"user_key_epoch_changed","userId":"user-bob","keyEpoch":1.5}"#,
        r#"{"type":"user_key_epoch_changed","userId":"user-bob","keyEpoch":4294967296}"#,
        r#"{"type":"user_key_epoch_changed","userId":"","keyEpoch":2}"#,
        r#"{"type":"user_key_epoch_changed","keyEpoch":2}"#,
        r#"{"type":"user_key_epoch_changed","userId":"user-bob"}"#,
    ] {
        assert!(parse_ws_server_message(bad).is_err(), "accepted {bad}");
    }
}

#[test]
fn apply_server_hint_keeps_max_key_epoch_per_user() {
    let mut effects = RealtimeEffects::default();
    for epoch in [3, 2, 5] {
        apply_server_hint_message(
            WsServerMessage::UserKeyEpochChanged {
                user_id: "bob".to_owned(),
                key_epoch: epoch,
            },
            &mut effects,
        );
    }
    assert_eq!(effects.outcome, RealtimeOutcomeKind::Normal);
    assert_eq!(effects.user_key_epochs.get("bob"), Some(&5));
}
