//! The limits of the readers for required fields.

use serde_json::{Value, json};

use super::{
    opt_string, req_array, req_epoch, req_number, req_object, req_str, req_strings, req_value,
};
use crate::sync::SyncError;

fn refusal<T>(read: Result<T, SyncError>) -> Option<String> {
    read.err().map(|err| err.to_string())
}

#[test]
fn an_epoch_is_a_whole_number_from_one_to_the_largest_u32() {
    let read = |epoch: Value| req_epoch(&json!({ "epoch": epoch }), "epoch", "head");
    assert_eq!(read(json!(1)).ok(), Some(1));
    assert_eq!(read(json!(u32::MAX)).ok(), Some(u32::MAX));
    for wrong in [json!(0), json!(-1), json!(1.5), json!("1"), Value::Null] {
        let said = refusal(read(wrong)).unwrap_or_default();
        assert!(said.contains("head missing positive epoch"), "{said}");
    }
    let said = refusal(read(json!(u64::from(u32::MAX) + 1))).unwrap_or_default();
    assert!(said.contains("head epoch exceeds u32"), "{said}");
}

#[test]
fn a_field_of_another_kind_counts_as_missing() {
    let val = json!({ "text": "", "list": {}, "object": [], "null": null });
    for said in [
        refusal(req_str(&val, "text", "head")),
        refusal(req_str(&val, "list", "head")),
        refusal(req_array(&val, "list", "head")),
        refusal(req_object(&val, "object", "head")),
        refusal(req_value(&val, "absent", "head")),
        refusal(req_value(&json!("text"), "text", "head")),
    ] {
        let said = said.unwrap_or_default();
        assert!(said.contains("head missing "), "{said}");
    }
    assert_eq!(req_value(&val, "null", "head").ok(), Some(&Value::Null));
}

#[test]
fn a_number_is_whole_and_fits_its_type() {
    let read = |number: Value| req_number::<u8>(&json!({ "size": number }), "size", "part");
    assert_eq!(read(json!(0)).ok(), Some(0));
    assert_eq!(read(json!(255)).ok(), Some(255));
    for wrong in [json!(-1), json!(1.5), json!("1"), Value::Null] {
        let said = refusal(read(wrong)).unwrap_or_default();
        assert!(said.contains("part missing size"), "{said}");
    }
    let said = refusal(read(json!(256))).unwrap_or_default();
    assert!(said.contains("part size is too large"), "{said}");
}

#[test]
fn a_list_of_strings_has_no_gap() {
    let read = |ids: Value| {
        let val = json!({ "ids": ids });
        req_strings(&val, "ids", "head").map(|ids| ids.join(","))
    };
    assert_eq!(read(json!(["b", "a"])).ok().as_deref(), Some("b,a"));
    assert_eq!(read(json!([])).ok().as_deref(), Some(""));
    for wrong in [json!(["a", ""]), json!(["a", 1]), json!([null])] {
        let said = refusal(read(wrong)).unwrap_or_default();
        assert!(
            said.contains("head ids must be non-empty strings"),
            "{said}"
        );
    }
    let said = refusal(read(Value::Null)).unwrap_or_default();
    assert!(said.contains("head missing ids"), "{said}");
}

#[test]
fn a_string_may_be_left_out() {
    let val = json!({ "text": "a", "empty": "", "number": 1, "null": null });
    let read = |field| opt_string(&val, field);
    assert_eq!(read("text").as_deref(), Some("a"));
    assert_eq!(read("empty").as_deref(), Some(""));
    for field in ["number", "null", "absent"] {
        assert_eq!(read(field), None, "{field}");
    }
}
