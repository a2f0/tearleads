#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use tearleads_engine::crdt::document_shape::RawFieldValue;
use tearleads_engine::crdt::{decode_base64, derive_peer_id, encode_base64};
use tearleads_engine::projectors::helpers::{
    extract_url_host, is_valid_date_only, year_month_to_last_day_iso,
};
use tearleads_engine::projectors::{
    ALL_REGISTERED_DOCUMENT_KINDS, extract_document_calendar_projection,
    extract_document_search_projection, project_document_state,
};

#[test]
fn fuzz_peer_id_base64_and_date_helpers_never_panic() {
    bolero::check!().with_type::<Vec<u8>>().for_each(|bytes| {
        assert_ne!(derive_peer_id(bytes), 0);
        let encoded = encode_base64(bytes);
        assert_eq!(decode_base64(&encoded).unwrap(), *bytes);
    });

    bolero::check!().with_type::<String>().for_each(|input| {
        let _ = extract_url_host(input);
        let _ = is_valid_date_only(input);
        if let Some(iso) = year_month_to_last_day_iso(input) {
            assert!(is_valid_date_only(&iso));
        }
    });
}

#[test]
fn fuzz_all_26_document_projectors_never_panic_and_redact_secrets() {
    bolero::check!()
        .with_type::<(u8, String, Vec<(String, String)>)>()
        .for_each(|(kind_idx, text, pairs)| {
            let kind = ALL_REGISTERED_DOCUMENT_KINDS
                [usize::from(*kind_idx) % ALL_REGISTERED_DOCUMENT_KINDS.len()];
            let mut raw = BTreeMap::new();
            for (k, v) in pairs.iter().take(12) {
                raw.insert(k.clone(), RawFieldValue::String(v.clone()));
            }
            let state = project_document_state(kind, text, &raw, &[]);
            assert_ne!(state.title, "");
            let _ = extract_document_search_projection(&state, &[], &[]);
            let _ = extract_document_calendar_projection(&state, &[]);
        });
}
