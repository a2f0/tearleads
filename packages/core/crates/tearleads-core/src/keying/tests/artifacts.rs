//! What crosses as an artifact, and what a request may not carry.

use tearleads_proto::v1 as proto;

use crate::CoreError;
use crate::canonical::KeyingHashDomain;
use crate::keying::limits::{MAX_KEYING_ARTIFACT_JSON_BYTES, MAX_KEYING_ARTIFACT_NOTES};
use crate::keying::reader::{read_non_negative_integer, read_string};
use crate::keying::{
    Draft, JsType, KeyingRefusal, KeyingVerificationCode, canonical_text, domain_hash,
    read_artifact, read_artifacts,
};

fn artifact(json: &str, notes: &[(&[&str], proto::JsValueKind)]) -> proto::ArtifactJson {
    proto::ArtifactJson {
        json: json.to_owned(),
        notes: notes
            .iter()
            .map(|(path, kind)| proto::JsValueNote {
                path: path.iter().map(|segment| (*segment).to_owned()).collect(),
                kind: (*kind).into(),
            })
            .collect(),
    }
}

fn malformed(artifact: Option<&proto::ArtifactJson>) -> String {
    match read_artifact(artifact, "state", |_| Ok(())) {
        Err(CoreError::InvalidArgument(message)) => message,
        other => panic!("expected a malformed request, got {other:?}"),
    }
}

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
        })
        .collect();
    assert_eq!(
        malformed(Some(&noted)),
        "state is larger than a keying request may carry"
    );
    noted.notes.pop();
    assert!(read_artifact(Some(&noted), "state", |_| Ok(())).is_ok());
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
fn a_noted_value_reads_as_the_javascript_value_it_was() {
    use proto::JsValueKind as Kind;
    let noted = artifact(
        r#"{"gone":null,"zero":0,"nan":null,"map":null,"text":"a\ufffd","deep":null,"null":null}"#,
        &[
            (&["gone"], Kind::Undefined),
            (&["zero"], Kind::NegativeZero),
            (&["nan"], Kind::NonFiniteNumber),
            (&["map"], Kind::NotJson),
            (&["text"], Kind::IllFormedString),
            (&["deep"], Kind::TooDeep),
        ],
    );
    let answer = read_artifact(Some(&noted), "state", |root| {
        let record = root.as_record().unwrap();
        assert!(record.get("gone").is_undefined());
        assert!(record.get("absent").is_undefined());
        assert!(record.get("null").is_null());
        assert!(!record.get("gone").is_null());
        let zero = record.get("zero").as_number().unwrap();
        assert!(zero == 0.0 && zero.is_sign_negative());
        assert!(record.get("nan").as_number().unwrap().is_nan());
        assert!(matches!(record.get("map").classify(), JsType::NotJson));
        assert!(matches!(record.get("deep").classify(), JsType::NotJson));
        let text = record.get("text").as_string().unwrap();
        assert!(!text.is_well_formed());
        assert_eq!((text.as_str(), text.utf16_len()), ("a\u{fffd}", 2));
        Err::<(), _>(KeyingRefusal::error("read"))
    });
    assert_eq!(answer.unwrap().unwrap_err().message, "read");
}

/// The backstop: a verifier that accepts after a reader handed it a stand-in.
#[test]
fn a_verifier_cannot_accept_a_value_the_text_only_approximates() {
    use proto::JsValueKind as Kind;
    let surrogate = artifact(
        r#"{"id":"a\ufffd","n":1}"#,
        &[(&["id"], Kind::IllFormedString)],
    );
    let zero = artifact(r#"{"id":"a","n":0}"#, &[(&["n"], Kind::NegativeZero)]);
    let clean = artifact(r#"{"id":"a\ufffd","n":0}"#, &[]);

    // A careless port: it reads the fields and hashes their stand-ins.
    let careless = |root: crate::keying::JsValue<'_>| {
        let record = root.as_record().unwrap();
        let id = read_string(record, "id", "thing")?.as_str();
        let n = read_non_negative_integer(record, "n", "thing")?;
        domain_hash(
            KeyingHashDomain::AccessEvent,
            Draft::object([("id", id.into()), ("n", (n + 0.0).into())]),
        )
    };
    for approximated in [&surrogate, &zero] {
        let refusal = read_artifact(Some(approximated), "state", careless)
            .unwrap()
            .unwrap_err();
        assert_eq!(
            refusal.verification_code(),
            Some(KeyingVerificationCode::InvalidShape)
        );
        assert!(
            refusal
                .message
                .starts_with("artifact holds a lone surrogate")
        );
    }
    // The same port on an artifact that is what its text says is answered.
    assert!(
        read_artifact(Some(&clean), "state", careless)
            .unwrap()
            .is_ok()
    );

    // A port that hands the serializer what it read is refused in the
    // TypeScript's own words, before the backstop.
    let faithful = |root: crate::keying::JsValue<'_>| {
        let record = root.as_record().unwrap();
        let id = read_string(record, "id", "thing")?;
        let n = read_non_negative_integer(record, "n", "thing")?;
        domain_hash(
            KeyingHashDomain::AccessEvent,
            Draft::object([("id", id.into()), ("n", n.into())]),
        )
    };
    let messages: Vec<String> = [&surrogate, &zero]
        .into_iter()
        .map(|noted| {
            read_artifact(Some(noted), "state", faithful)
                .unwrap()
                .unwrap_err()
                .message
        })
        .collect();
    assert_eq!(
        messages,
        [
            "payload.payload.id must be well-formed Unicode",
            "payload.payload.n contains negative zero",
        ]
    );

    // A noted value no reader touched does not taint an answer.
    let ignored = read_artifact(Some(&surrogate), "state", |root| {
        read_non_negative_integer(root.as_record().unwrap(), "n", "thing")
    });
    assert_eq!(ignored.unwrap().unwrap().to_bits(), 1.0_f64.to_bits());
}

#[test]
fn the_backstop_covers_every_artifact_of_a_request() {
    let clean = artifact(r#"{"id":"a"}"#, &[]);
    let noted = artifact(
        r#"{"id":"a\ufffd"}"#,
        &[(&["id"], proto::JsValueKind::IllFormedString)],
    );
    let read_both = |pair: [crate::keying::JsValue<'_>; 2]| {
        for root in pair {
            read_string(root.as_record().unwrap(), "id", "thing")?;
        }
        Ok(())
    };
    let answer = |first, second| {
        read_artifacts(
            [(Some(first), "first"), (Some(second), "second")],
            read_both,
        )
        .unwrap()
    };
    assert!(answer(&clean, &clean).is_ok());
    assert!(answer(&clean, &noted).is_err());
    assert!(answer(&noted, &clean).is_err());
    assert_eq!(
        read_artifacts([(Some(&clean), "first"), (None, "second")], read_both).unwrap_err(),
        CoreError::InvalidArgument("second is required".to_owned())
    );
}

/// `depth` arrays, one inside the other, around `leaf`.
fn nested(depth: usize, leaf: &str) -> String {
    format!("{}{leaf}{}", "[".repeat(depth), "]".repeat(depth))
}

#[test]
fn the_guard_counts_depth_from_where_it_starts() {
    // 128 arrays is the deepest canonical JSON there is.
    let deepest = artifact(&nested(128, "1"), &[]);
    let text = read_artifact(Some(&deepest), "state", |root| canonical_text(root.into()));
    assert_eq!(text.unwrap().unwrap(), nested(128, "1"));

    // One level more is cut off where it crosses, and refused by its path.
    let path: Vec<String> = vec!["0".to_owned(); 128];
    let mut cut = artifact(&nested(128, "null"), &[]);
    cut.notes = vec![proto::JsValueNote {
        path,
        kind: proto::JsValueKind::TooDeep.into(),
    }];
    let refusal = read_artifact(Some(&cut), "state", |root| canonical_text(root.into()));
    assert_eq!(
        refusal.unwrap().unwrap_err().message,
        format!(
            "payload{} nests more than 128 levels deep",
            "[0]".repeat(128)
        )
    );

    // A verifier that wraps what it read counts the wrapping too.
    let wrapped = read_artifact(Some(&deepest), "state", |root| {
        canonical_text(Draft::object([("value", root.into())]))
    });
    assert_eq!(
        wrapped.unwrap().unwrap_err().message,
        format!(
            "payload.value{} nests more than 128 levels deep",
            "[0]".repeat(127)
        )
    );
}
