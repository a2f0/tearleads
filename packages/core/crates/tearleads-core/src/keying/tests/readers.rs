use super::field;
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
use crate::keying::{Draft, JsString, JsValue, KeyingResult};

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
