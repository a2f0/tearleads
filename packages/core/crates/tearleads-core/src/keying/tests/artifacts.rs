//! What a keying request may carry, and what makes one malformed.

use tearleads_proto::v1 as proto;

use super::{artifact, malformed};
use crate::canonical::parse_canonical_json_within;
use crate::keying::limits::{
    MAX_KEYING_ARTIFACT_JSON_BYTES, MAX_KEYING_ARTIFACT_NOTES, MAX_KEYING_ARTIFACT_VALUES,
};
use crate::keying::read_artifact;

#[test]
fn a_request_without_its_artifact_or_with_one_that_does_not_read_is_malformed() {
    assert_eq!(malformed(None), "state is required");
    for json in ["", "{", "[-0]", "{\"a\":1,\"a\":2}", "\"\\ud800\""] {
        let message = malformed(Some(&artifact(json, &[])));
        assert!(
            message.starts_with("state is not canonical JSON: "),
            "{message}"
        );
    }
}

#[test]
fn a_request_larger_than_a_keying_request_carries_is_malformed() {
    let oversized = format!("\"{}\"", "a".repeat(MAX_KEYING_ARTIFACT_JSON_BYTES));
    assert_eq!(
        malformed(Some(&artifact(&oversized, &[]))),
        "state is larger than a keying request may carry"
    );

    let items = vec!["null"; MAX_KEYING_ARTIFACT_NOTES + 1].join(",");
    let indexes: Vec<String> = (0..=MAX_KEYING_ARTIFACT_NOTES)
        .map(|index| index.to_string())
        .collect();
    let mut noted = artifact(&format!("[{items}]"), &[]);
    noted.notes = indexes
        .iter()
        .map(|index| proto::JsValueNote {
            path: vec![index.clone()],
            kind: proto::JsValueKind::Undefined.into(),
            utf16: Vec::new(),
        })
        .collect();
    assert_eq!(
        malformed(Some(&noted)),
        "state is larger than a keying request may carry"
    );
    noted.notes.pop();
    assert!(read_artifact(Some(&noted), "state", |_| Ok(())).is_ok());

    // What a note carries counts as the text does: the name of a property
    // the text leaves out, and the code units of a string.
    let long = "a".repeat(MAX_KEYING_ARTIFACT_JSON_BYTES);
    let named = artifact("{}", &[(&[long.as_str()], proto::JsValueKind::HiddenKey)]);
    assert_eq!(
        malformed(Some(&named)),
        "state is larger than a keying request may carry"
    );
    let mut spelled = artifact(
        r#""a\ufffd""#,
        &[(&[], proto::JsValueKind::IllFormedString)],
    );
    assert!(read_artifact(Some(&spelled), "state", |_| Ok(())).is_ok());
    spelled.notes.first_mut().unwrap().utf16 = vec![0; MAX_KEYING_ARTIFACT_JSON_BYTES];
    assert_eq!(
        malformed(Some(&spelled)),
        "state is larger than a keying request may carry"
    );
}

#[test]
fn a_note_that_does_not_fit_the_text_is_malformed() {
    use proto::JsValueKind as Kind;
    let json = r#"{"a":null,"b":0,"c":"x\ufffd","d":[null],"e":"plain"}"#;
    let misfits: &[(&[&str], Kind)] = &[
        (&["missing"], Kind::Undefined),
        (&["a", "deeper"], Kind::Undefined),
        (&["d", "1"], Kind::Undefined),
        (&["d", "00"], Kind::Undefined),
        (&["d", "+0"], Kind::Undefined),
        (&["b"], Kind::Undefined),
        (&["a"], Kind::NegativeZero),
        (&["e"], Kind::IllFormedString),
        (&["a"], Kind::IllFormedString),
        (&["a"], Kind::Unspecified),
        (&[], Kind::HiddenKey),
        (&["a", "key"], Kind::HiddenKey),
        (&["well-formed"], Kind::IllFormedKey),
        (&[], Kind::Undefined),
    ];
    for misfit in misfits {
        let message = malformed(Some(&artifact(json, core::slice::from_ref(misfit))));
        assert_eq!(
            message, "state has a note that does not fit its JSON text",
            "{misfit:?}"
        );
    }
    // A kind the core does not know, and a value noted twice.
    let mut unknown = artifact(json, &[(&["a"], Kind::Undefined)]);
    unknown.notes.first_mut().unwrap().kind = 99;
    assert!(malformed(Some(&unknown)).contains("does not fit"));
    let twice = artifact(json, &[(&["a"], Kind::Undefined), (&["a"], Kind::NotJson)]);
    assert!(malformed(Some(&twice)).contains("does not fit"));

    // A note's code units are held to its stand-in: only a string with a
    // lone surrogate carries any, in whole units, and they are that string.
    let with_units = |kind: Kind, path: &[&str], units: &[u8]| {
        let mut noted = artifact(json, &[(path, kind)]);
        noted.notes.first_mut().unwrap().utf16 = units.to_vec();
        malformed(Some(&noted))
    };
    let string = Kind::IllFormedString;
    for (kind, path, units) in [
        (Kind::Undefined, &["a"][..], &[0xd8, 0][..]),
        (Kind::HiddenKey, &["hidden"][..], &[0xd8, 0][..]),
        (string, &["c"][..], &[][..]),
        (string, &["c"][..], &[0, 0x78, 0xd8][..]),
        (string, &["c"][..], &[0, 0x78, 0xff, 0xfd][..]),
        (string, &["c"][..], &[0, 0x79, 0xd8, 0][..]),
        (string, &["c"][..], &[0, 0x78, 0xd8, 0, 0, 0x78][..]),
        (string, &["c"][..], &[0, 0x78, 0xd8, 0x3d, 0xde, 0][..]),
    ] {
        assert!(
            with_units(kind, path, units).contains("does not fit"),
            "{kind:?} {units:?}"
        );
    }

    let fits = artifact(
        json,
        &[
            (&["a"], Kind::Undefined),
            (&["b"], Kind::NegativeZero),
            (&["c"], Kind::IllFormedString),
            (&["d", "0"], Kind::NotJson),
            (&["hidden"], Kind::HiddenKey),
            (&["b\u{fffd}"], Kind::IllFormedKey),
        ],
    );
    assert!(read_artifact(Some(&fits), "state", |_| Ok(())).is_ok());
}

#[test]
fn an_artifact_of_more_values_than_a_keying_request_carries_is_malformed() {
    // The array is one value and each item one more.
    let items = |count: usize| format!("[{}]", vec!["0"; count].join(","));
    let most = artifact(&items(MAX_KEYING_ARTIFACT_VALUES - 1), &[]);
    assert!(read_artifact(Some(&most), "state", |_| Ok(())).is_ok());
    let one_more = artifact(&items(MAX_KEYING_ARTIFACT_VALUES), &[]);
    assert_eq!(
        malformed(Some(&one_more)),
        "state is not canonical JSON: canonical JSON holds more values than its reader allows"
    );
    assert!(parse_canonical_json_within("[1,[2]]", 4).is_ok());
    assert!(parse_canonical_json_within("[1,[2]]", 3).is_err());
}
