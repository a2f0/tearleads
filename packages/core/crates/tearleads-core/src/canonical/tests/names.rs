//! Signed names and the signing authority a signed device name designates.

use crate::canonical::{
    ArtifactSigner, check_signed_name, device_signer_name, parse_artifact_signer,
    same_artifact_signer_device,
};
use crate::verification::KeyingVerificationCode;

const DEVICE_ID: &str = "1111aaaa-1111-4111-8111-11111111ffff";
const OTHER_DEVICE_ID: &str = "22222222-2222-4222-8222-222222222222";

fn refusal(name: &str, max_length: usize) -> String {
    let refusal = check_signed_name(name, max_length, "access event.eventId").unwrap_err();
    assert_eq!(refusal.code, KeyingVerificationCode::InvalidShape);
    refusal.message
}

#[test]
fn a_signed_name_is_bounded_in_utf16_code_units() {
    assert!(check_signed_name("laptop", 128, "label").is_ok());
    assert!(check_signed_name(&"a".repeat(128), 128, "label").is_ok());
    assert_eq!(
        refusal(&"a".repeat(129), 128),
        "access event.eventId may be at most 128 characters"
    );
    // A basic-plane character is one code unit whatever its UTF-8 length.
    assert!(check_signed_name(&"\u{4e2d}".repeat(128), 128, "label").is_ok());
    assert!(check_signed_name(&"\u{4e2d}".repeat(129), 128, "label").is_err());
    // A supplementary character is two.
    assert!(check_signed_name(&"\u{1f600}".repeat(64), 128, "label").is_ok());
    assert_eq!(
        refusal(&"\u{1f600}".repeat(64), 127),
        "access event.eventId may be at most 127 characters"
    );
    assert!(check_signed_name(&format!("a{}", "\u{1f600}".repeat(64)), 128, "label").is_err());
}

#[test]
fn a_signed_name_holds_no_control_character_and_is_not_empty() {
    assert_eq!(refusal("", 128), "access event.eventId must be a string");
    for control in [
        '\u{0}', '\u{1}', '\t', '\n', '\r', '\u{1f}', '\u{7f}', '\u{80}', '\u{9f}',
    ] {
        for name in [
            control.to_string(),
            format!("lap{control}top"),
            format!("laptop{control}"),
        ] {
            assert_eq!(
                refusal(&name, 128),
                "access event.eventId may not hold a control character",
                "{name:?}"
            );
        }
    }
    // Printable or formatting characters beside the control ranges are kept.
    for kept in [
        ' ',
        '~',
        '\u{a0}',
        '\u{ad}',
        '\u{200b}',
        '\u{2028}',
        '\u{feff}',
        '\u{1f600}',
    ] {
        assert!(check_signed_name(&format!("lap{kept}top"), 128, "label").is_ok());
    }
    // A name far past the limit is refused for its length all the same.
    assert_eq!(
        refusal(&"\u{1f600}".repeat(1_000_000), 128),
        "access event.eventId may be at most 128 characters"
    );
    assert!(check_signed_name("laptop", 0, "label").is_err());
    // Length is judged first, as the TypeScript reader judged it.
    assert_eq!(
        refusal(&"\n".repeat(4), 3),
        "access event.eventId may be at most 3 characters"
    );
}

#[test]
fn a_device_signer_name_round_trips() {
    let state_hash = "a".repeat(64);
    let name = device_signer_name(DEVICE_ID, &state_hash).unwrap();
    assert_eq!(name, format!("device:{DEVICE_ID}:{state_hash}"));
    assert!(name.len() <= 128);
    assert_eq!(
        parse_artifact_signer(&name),
        ArtifactSigner::Device {
            device_id: DEVICE_ID,
            state_hash: &state_hash,
        }
    );
}

#[test]
fn any_other_name_is_the_root_key() {
    let state_hash = "a".repeat(64);
    for name in [
        String::new(),
        format!("signing-key:{}", "b".repeat(64)),
        "laptop".to_owned(),
        "root".to_owned(),
        "device:".to_owned(),
        format!("device:{DEVICE_ID}"),
        format!("device:{DEVICE_ID}:"),
        format!("device:{DEVICE_ID}:{}", "a".repeat(63)),
        format!("device:{DEVICE_ID}:{}", "a".repeat(65)),
        format!("device:{DEVICE_ID}:{}", "A".repeat(64)),
        format!("device:{DEVICE_ID}:{}", "g".repeat(64)),
        format!("device:{DEVICE_ID}:{state_hash} "),
        format!(" device:{DEVICE_ID}:{state_hash}"),
        format!("device:{DEVICE_ID}:{state_hash}\n"),
        format!("device:{DEVICE_ID}:{state_hash}:"),
        format!("device:{DEVICE_ID}:{state_hash}:{state_hash}"),
        format!("Device:{DEVICE_ID}:{state_hash}"),
        format!("device:{}:{state_hash}", DEVICE_ID.to_uppercase()),
        format!("device:{}:{state_hash}", DEVICE_ID.replace('-', "")),
        format!("device:{}:{state_hash}", DEVICE_ID.replace('-', "_")),
        format!("device:1111aaa-a1111-4111-8111-11111111ffff:{state_hash}"),
        format!("device:{DEVICE_ID}\u{1f600}:{state_hash}"),
        format!("device:{}:{state_hash}", "\u{ff11}".repeat(12)),
    ] {
        assert_eq!(
            parse_artifact_signer(&name),
            ArtifactSigner::Root,
            "{name:?}"
        );
    }
}

#[test]
fn a_malformed_device_or_state_is_refused_when_naming() {
    let state_hash = "a".repeat(64);
    assert_eq!(device_signer_name("laptop", &state_hash), None);
    assert_eq!(device_signer_name(DEVICE_ID, "abc"), None);
    assert_eq!(device_signer_name(DEVICE_ID, &"A".repeat(64)), None);
    assert_eq!(
        device_signer_name(&DEVICE_ID.to_uppercase(), &state_hash),
        None
    );
    assert_eq!(device_signer_name("", ""), None);
    assert_eq!(
        device_signer_name(&format!("{DEVICE_ID}:"), &state_hash),
        None
    );
}

#[test]
fn two_root_names_match_and_a_device_name_matches_only_itself() {
    let state_hash = "a".repeat(64);
    let other_state_hash = "b".repeat(64);
    let root_key = format!("signing-key:{state_hash}");
    assert!(same_artifact_signer_device("root", "root"));
    assert!(same_artifact_signer_device("root", &root_key));
    assert!(same_artifact_signer_device(&root_key, "root"));
    assert!(same_artifact_signer_device("", "laptop"));

    let first = device_signer_name(DEVICE_ID, &state_hash).unwrap();
    let other_state = device_signer_name(DEVICE_ID, &other_state_hash).unwrap();
    let other_device = device_signer_name(OTHER_DEVICE_ID, &state_hash).unwrap();
    assert!(same_artifact_signer_device(&first, &first));
    assert!(!same_artifact_signer_device(&first, &other_state));
    assert!(!same_artifact_signer_device(&first, &other_device));
    assert!(!same_artifact_signer_device(&first, "root"));
    assert!(!same_artifact_signer_device("root", &first));
}
