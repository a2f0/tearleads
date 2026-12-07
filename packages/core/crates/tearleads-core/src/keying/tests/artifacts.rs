//! What crosses as an artifact, and what a request may not carry.

use tearleads_proto::v1 as proto;

use crate::CoreError;
use crate::canonical::{
    CanonicalJson, KeyingHashDomain, parse_canonical_json, parse_canonical_json_within,
};
use crate::keying::limits::{
    MAX_KEYING_ARTIFACT_JSON_BYTES, MAX_KEYING_ARTIFACT_NOTES, MAX_KEYING_ARTIFACT_VALUES,
};
use crate::keying::reader::{read_non_negative_integer, read_string};
use crate::keying::{
    Draft, JsString, JsType, KeyingRefusal, KeyingVerificationCode, canonical_text, domain_hash,
    normalize_canonical_json_value, read_artifact, read_artifacts, refuse_error,
};

/// The code units of the string a stand-in stands for when each `U+FFFD` in
/// it was a lone surrogate.
fn lone_surrogates(stand_in: &str) -> Vec<u8> {
    stand_in
        .encode_utf16()
        .map(|unit| if unit == 0xfffd { 0xd800 } else { unit })
        .flat_map(u16::to_be_bytes)
        .collect()
}

/// The string `json` holds at `path`, if it holds one there.
fn string_at(json: &str, path: &[&str]) -> Option<String> {
    let parsed = parse_canonical_json(json).ok()?;
    let mut value = &parsed;
    for segment in path {
        value = match value {
            CanonicalJson::Object(object) => object.get(segment)?,
            CanonicalJson::Array(items) => items.get(segment.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    value.as_str().map(str::to_owned)
}

/// An artifact with `notes`. A note of a string with a lone surrogate
/// carries the code units its stand-in in `json` stands for.
fn artifact(json: &str, notes: &[(&[&str], proto::JsValueKind)]) -> proto::ArtifactJson {
    proto::ArtifactJson {
        json: json.to_owned(),
        notes: notes
            .iter()
            .map(|(path, kind)| proto::JsValueNote {
                path: path.iter().map(|segment| (*segment).to_owned()).collect(),
                kind: (*kind).into(),
                utf16: (*kind == proto::JsValueKind::IllFormedString)
                    .then(|| string_at(json, path))
                    .flatten()
                    .map(|stand_in| lone_surrogates(&stand_in))
                    .unwrap_or_default(),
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
        utf16: Vec::new(),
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

/// A note that refuses nothing sits at the bottom of a chain of objects. Each
/// object on the way is guarded once, not once for each object above it.
#[test]
fn the_guard_visits_each_value_once_however_deep_a_note_is() {
    let depth = 127;
    let json = format!("{}1{}", "{\"a\":".repeat(depth), "}".repeat(depth));
    let mut path = vec!["a"; depth - 1];
    path.push("hidden");
    let noted = artifact(&json, &[(&path, proto::JsValueKind::HiddenKey)]);
    let text = read_artifact(Some(&noted), "state", |root| canonical_text(root.into()));
    assert_eq!(text.unwrap().unwrap(), json);
}

#[test]
fn canonical_json_built_by_a_verifier_is_held_to_the_depth_limit_where_it_is_put() {
    let deepest = artifact(&nested(128, "1"), &[]);
    let answer = read_artifact(Some(&deepest), "state", |root| {
        // At the root it is as deep as canonical JSON may be.
        let normalized = normalize_canonical_json_value(root, "thing")?;
        assert_eq!(
            canonical_text(Draft::Json(normalized.clone()))?,
            nested(128, "1")
        );
        // One property down, its innermost array is one level too deep.
        canonical_text(Draft::object([("value", Draft::Json(normalized))]))
    });
    assert_eq!(
        answer.unwrap().unwrap_err().message,
        format!(
            "payload.value{} nests more than 128 levels deep",
            "[0]".repeat(127)
        )
    );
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

/// Asking what a value is hands nothing out: only a string with a lone
/// surrogate or a negative zero that is returned is remembered.
#[test]
fn a_stand_in_that_is_looked_at_and_not_taken_does_not_taint_an_answer() {
    use proto::JsValueKind as Kind;
    let noted = artifact(
        r#"{"id":"a�","n":0}"#,
        &[
            (&["id"], Kind::IllFormedString),
            (&["n"], Kind::NegativeZero),
        ],
    );
    let looked = read_artifact(Some(&noted), "state", |root| {
        let record = root.as_record().unwrap();
        let (id, n) = (record.get("id"), record.get("n"));
        assert!(!id.is_null() && !id.is_undefined() && !n.is_null() && !n.is_undefined());
        assert!(id.as_number().is_none() && id.as_array().is_none() && id.as_record().is_none());
        assert!(n.as_string().is_none() && n.as_array().is_none() && n.as_record().is_none());
        Ok(())
    });
    assert!(looked.unwrap().is_ok());
    for field in ["id", "n"] {
        let taken = read_artifact(Some(&noted), "state", |root| {
            let value = root.as_record().unwrap().get(field);
            assert!(value.as_string().is_some() || value.as_number().is_some());
            Ok(())
        });
        assert!(taken.unwrap().is_err(), "{field}");
    }
}

#[test]
fn a_string_with_a_lone_surrogate_compares_as_the_string_it_is() {
    let noted = artifact(
        r#"["a�","a�","a�","b"]"#,
        &[
            (&["0"], proto::JsValueKind::IllFormedString),
            (&["1"], proto::JsValueKind::IllFormedString),
        ],
    );
    let answer = read_artifact(Some(&noted), "state", |root| {
        let strings: Vec<JsString<'_>> = root
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item.as_string().unwrap())
            .collect();
        let [lone, same, stand_in, other] = strings.as_slice() else {
            panic!("four strings");
        };
        // The same lone surrogate twice is one string; its stand-in is another.
        assert_eq!(lone, same);
        assert_ne!(lone, stand_in);
        assert_eq!(lone.as_str(), stand_in.as_str());
        assert!(*stand_in == "a\u{fffd}" && *lone != "a\u{fffd}" && *other == "b");
        assert_eq!((lone.well_formed(), other.well_formed()), (None, Some("b")));
        assert_eq!((lone.utf16_len(), lone.is_well_formed()), (2, false));
        // D800 sorts below FFFD, and both below "b".
        assert_eq!(lone.canonical_cmp(*stand_in), core::cmp::Ordering::Less);
        assert_eq!(stand_in.canonical_cmp(*other), core::cmp::Ordering::Less);
        refuse_error::<()>("compared")
    });
    assert_eq!(answer.unwrap().unwrap_err().message, "compared");
}
