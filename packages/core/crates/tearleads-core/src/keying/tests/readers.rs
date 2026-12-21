use tearleads_proto::v1 as proto;

use super::field;
use crate::canonical::StringSet;
use crate::keying::document::ValueSet;
use crate::keying::enums::{
    AccessEventType, expected_object_kind_for_event_type, normalize_access_event_type,
    normalize_access_object_kind, normalize_container_access_level,
    normalize_container_grant_subject_type, normalize_content_object_kind,
    normalize_content_record_encryption_suite, normalize_kek_recipient_kind,
    normalize_managed_principal_kind,
};
use crate::keying::reader::{
    SortKey, assert_exact_keys, normalize_sorted_unique_array, normalize_unique_sorted_strings,
    read_content_record_id, read_hash_array, read_hash_string, read_non_negative_integer,
    read_nullable_hash_string, read_nullable_string, read_positive_integer, read_signed_at,
    read_string, read_string_array, read_version,
};
use crate::keying::signed_name::{
    read_access_event_name, read_bundle_signer_device_id, read_writer_device_id,
};
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, JsString, JsValue, KeyingRefusal, KeyingResult, read_artifact};

fn record_reader<'t>(operation: &str, args: Arguments<'t>) -> Option<KeyingResult<Draft<'t>>> {
    let (record, key, label) = field(args);
    Some(match operation {
        "readString" => read_string(record, key, label).map(Into::into),
        "readNullableString" => read_nullable_string(record, key, label).map(Into::into),
        "readHashString" => read_hash_string(record, key, label).map(Into::into),
        "readNullableHashString" => read_nullable_hash_string(record, key, label).map(Into::into),
        "readContentRecordId" => read_content_record_id(record, key, label).map(Into::into),
        "readPositiveInteger" => read_positive_integer(record, key, label).map(Into::into),
        "readNonNegativeInteger" => read_non_negative_integer(record, key, label).map(Into::into),
        "readSignedAt" => read_signed_at(record, key, label).map(Into::into),
        "readStringArray" => read_string_array(record, key, label).map(Into::into),
        _ => return None,
    })
}

#[test]
fn readers_answer_as_the_typescript_readers_do() {
    let ran = replay(
        include_str!("../vectors/foundation/readers.jsonl"),
        |operation, args| match operation {
            "readHashArray" => {
                read_hash_array(args.value("value"), args.text("label")).map(Into::into)
            }
            "readVersion" => {
                read_version(args.record("record"), args.text("label")).map(Into::into)
            }
            "assertExactKeys" => {
                let expected: Vec<&str> = args
                    .value("expectedKeys")
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|key| key.as_string().unwrap().as_str())
                    .collect();
                assert_exact_keys(args.value("value"), &expected, args.text("label"))?;
                Ok(args.value("value").into())
            }
            other => record_reader(other, args).unwrap_or_else(|| panic!("no reader {other}")),
        },
    );
    assert!(ran > 800, "{ran} reader vectors ran");
}

fn normalize_item(value: JsValue<'_>) -> KeyingResult<(JsString<'_>, f64)> {
    let record = assert_exact_keys(value, &["id", "rank"], "item")?;
    Ok((
        read_string(record, "id", "item")?,
        read_positive_integer(record, "rank", "item")?,
    ))
}

#[test]
fn set_normalizers_answer_as_the_typescript_normalizers_do() {
    let ran = replay(
        include_str!("../vectors/foundation/sets.jsonl"),
        |operation, args| {
            let values = args.value("values").as_array().unwrap();
            let label = args.text("label");
            match operation {
                "normalizeUniqueSortedStrings" => {
                    let strings: Vec<JsString<'_>> = values
                        .iter()
                        .map(|value| value.as_string().unwrap())
                        .collect();
                    normalize_unique_sorted_strings(strings, label).map(Into::into)
                }
                "normalizeSortedUniqueArray" => {
                    let items = normalize_sorted_unique_array(
                        values.iter(),
                        normalize_item,
                        |item| SortKey::from(item.0),
                        label,
                    )?;
                    Ok(Draft::Array(
                        items
                            .into_iter()
                            .map(|(id, rank)| {
                                Draft::object([("id", id.into()), ("rank", rank.into())])
                            })
                            .collect(),
                    ))
                }
                other => panic!("no set normalizer {other}"),
            }
        },
    );
    assert!(ran > 10, "{ran} set vectors ran");
}

#[test]
fn enum_readers_answer_as_the_typescript_readers_do() {
    let ran = replay(
        include_str!("../vectors/foundation/enums.jsonl"),
        |operation, args| {
            if operation == "expectedObjectKindForEventType" {
                let event_type = AccessEventType::parse(args.text("eventType")).unwrap();
                return Ok(expected_object_kind_for_event_type(event_type)
                    .as_str()
                    .into());
            }
            let (value, label) = (args.value("value"), args.text("label"));
            Ok(match operation {
                "normalizeAccessEventType" => normalize_access_event_type(value, label)?.as_str(),
                "normalizeAccessObjectKind" => normalize_access_object_kind(value, label)?.as_str(),
                "normalizeManagedPrincipalKind" => {
                    normalize_managed_principal_kind(value, label)?.as_str()
                }
                "normalizeKekRecipientKind" => normalize_kek_recipient_kind(value, label)?.as_str(),
                "normalizeContentObjectKind" => {
                    normalize_content_object_kind(value, label)?.as_str()
                }
                "normalizeContentRecordEncryptionSuite" => {
                    normalize_content_record_encryption_suite(value, label)?
                }
                "normalizeContainerAccessLevel" => {
                    normalize_container_access_level(value, label)?.as_str()
                }
                "normalizeContainerGrantSubjectType" => {
                    normalize_container_grant_subject_type(value, label)?.as_str()
                }
                other => panic!("no enum reader {other}"),
            }
            .into())
        },
    );
    assert!(ran > 250, "{ran} enum vectors ran");
}

#[test]
fn signed_name_readers_answer_as_the_typescript_readers_do() {
    let ran = replay(
        include_str!("../vectors/foundation/signed_names.jsonl"),
        |operation, args| {
            let record = args.record("record");
            match operation {
                "readWriterDeviceId" => read_writer_device_id(record),
                "readAccessEventName" => read_access_event_name(record, args.text("key")),
                "readBundleSignerDeviceId" => read_bundle_signer_device_id(record),
                other => panic!("no signed name reader {other}"),
            }
            .map(Into::into)
        },
    );
    assert!(ran > 200, "{ran} signed name vectors ran");
}

#[test]
fn sort_key_to_set_key_is_injective_across_surrogates_nuls_and_astral_values() {
    let cases: &[(&str, Vec<u16>)] = &[
        ("empty", vec![]),
        ("nul", "\0".encode_utf16().collect()),
        ("double-nul", "\0\0".encode_utf16().collect()),
        ("literal-nul-ud800", "\0ud800".encode_utf16().collect()),
        (
            "literal-double-nul-ud800",
            "\0\0ud800".encode_utf16().collect(),
        ),
        ("literal-fffd", "\u{fffd}".encode_utf16().collect()),
        ("lone-high-d800", vec![0xd800]),
        ("lone-high-d801", vec![0xd801]),
        ("lone-low-dc00", vec![0xdc00]),
        ("lone-low-dfff", vec![0xdfff]),
        ("reversed-pair", vec![0xdc00, 0xd800]),
        ("nul-before-surrogate", vec![0x0000, 0xd800]),
        ("surrogate-before-nul", vec![0xd800, 0x0000]),
        ("nul-around-surrogate", vec![0x0000, 0xd800, 0x0000]),
        ("surrogates-split-by-nul", vec![0xd800, 0x0000, 0xdc00]),
        ("surrogate-plus-literal-u", vec![0xd800, u16::from(b'u')]),
        ("astral-grinning", "😀".encode_utf16().collect()),
        ("astral-treble-clef", "𝄞".encode_utf16().collect()),
        ("astral-with-nul", "a😀\0b".encode_utf16().collect()),
        ("astral-high-only", vec![0xd83d]),
        ("astral-low-only", vec![0xde00]),
        (
            "literal-astral-escape",
            "\0ud83d\0ude00".encode_utf16().collect(),
        ),
        ("astral-then-lone-high", vec![0xd83d, 0xde00, 0xd83d]),
        ("lone-high-then-astral", vec![0xd83d, 0xd83d, 0xde00]),
    ];

    let mut seen = StringSet::new();
    for (label, units) in cases {
        let encoded = SortKey::from_utf16(units).to_set_key();
        assert_eq!(encoded, SortKey::from_utf16(units).to_set_key(), "{label}");
        assert!(
            seen.insert(encoded),
            "collision in SortKey::to_set_key for {label} ({units:04x?})"
        );
    }
    assert_eq!(seen.len(), cases.len());

    // End-to-end check through ValueSet with an ill-formed ArtifactJson string
    // carrying a lone 0xd800 alongside literal "\0ud800", "\0", and astral "😀".
    let artifact = proto::ArtifactJson {
        json: r#"["\u0000ud800","\ufffd","\u0000","😀","\u0000\ufffd"]"#.to_owned(),
        notes: vec![
            proto::JsValueNote {
                path: vec!["1".to_owned()],
                kind: proto::JsValueKind::IllFormedString.into(),
                utf16: 0xd800_u16.to_be_bytes().to_vec(),
            },
            proto::JsValueNote {
                path: vec!["4".to_owned()],
                kind: proto::JsValueKind::IllFormedString.into(),
                utf16: [0x0000_u16, 0xd800_u16]
                    .into_iter()
                    .flat_map(u16::to_be_bytes)
                    .collect(),
            },
        ],
    };
    let answer = read_artifact(Some(&artifact), "values", |root| {
        let items = root.as_array().unwrap();
        let set = ValueSet::of_array(items);
        assert_eq!(set.len(), 5);
        for item in items.iter() {
            assert!(set.has(item));
        }
        assert!(!set.has_text(JsString::from("\u{fffd}")));
        assert!(!set.has_text(JsString::from("\0\0ud800")));
        Err::<(), _>(KeyingRefusal::error("checked"))
    });
    assert_eq!(answer.unwrap().unwrap_err().message, "checked");
}
