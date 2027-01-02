//! The limits of the readers for required fields.

use serde_json::{Value, json};

use super::{req_array, req_epoch, req_object, req_str, req_value};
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
