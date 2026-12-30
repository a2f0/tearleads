#![allow(clippy::unwrap_used, clippy::expect_used)]

use crate::auth::device_keys::{UserDeviceDescriptor, UserDevicePlatform, is_refused_os_char};

fn descriptor(os: &str) -> UserDeviceDescriptor {
    UserDeviceDescriptor {
        platform: UserDevicePlatform::Desktop,
        os: Some(os.to_owned()),
    }
}

#[test]
fn an_os_name_refuses_control_and_format_characters() {
    for refused in [
        '\u{0}',
        '\n',
        '\u{1f}',
        '\u{7f}',
        '\u{80}',
        '\u{85}',
        '\u{9f}',
        '\u{ad}',
        '\u{61c}',
        '\u{200b}',
        '\u{200d}',
        '\u{200e}',
        '\u{202e}',
        '\u{2066}',
        '\u{2069}',
        '\u{feff}',
        '\u{e0001}',
        '\u{e007f}',
    ] {
        assert!(is_refused_os_char(refused), "{refused:?}");
        let os = format!("mac{refused}OS");
        assert!(descriptor(&os).encode_canonical().is_err(), "{os:?}");
        let plaintext = format!(
            r#"{{"os":{},"platform":"desktop","version":1}}"#,
            serde_json::to_string(&os).unwrap()
        );
        assert_eq!(
            UserDeviceDescriptor::decode_canonical(plaintext.as_bytes()),
            None,
            "{os:?}"
        );
    }
}

#[test]
fn an_os_name_keeps_printable_text() {
    for kept in [
        "macOS 26",
        "Windows 11",
        "iPadOS 19.1",
        "\u{6f22}\u{5b57}",
        "a\u{a0}b",
        "a\u{2028}b",
        "\u{1f600}",
    ] {
        let encoded = descriptor(kept).encode_canonical().unwrap();
        assert_eq!(
            UserDeviceDescriptor::decode_canonical(&encoded),
            Some(descriptor(kept)),
            "{kept:?}"
        );
    }
    // Neighbours of the refused ranges stay printable.
    for kept in [
        '\u{a0}',
        '\u{ae}',
        '\u{2010}',
        '\u{2065}',
        '\u{fefe}',
        '\u{e0080}',
    ] {
        assert!(!is_refused_os_char(kept), "{kept:?}");
    }
}
