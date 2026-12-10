#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use tearleads_engine::backup::decoder::{decode_backup_archive, inspect_backup_manifest};
use tearleads_engine::blobs::envelope::{decrypt_blob_range, read_encrypted_blob_envelope};
use tearleads_engine::blobs::{PureRustBulkCrypto, SliceBlobSource};
use tearleads_engine::crdt::document_shape::{DocumentRow, RawFieldValue};
use tearleads_engine::crdt::{decode_base64, derive_peer_id, encode_base64};
use tearleads_engine::projectors::helpers::{
    extract_url_host, is_valid_date_only, is_valid_iana_time_zone, year_month_to_last_day_iso,
};
use tearleads_engine::projectors::{
    ALL_REGISTERED_DOCUMENT_KINDS, extract_document_calendar_projection,
    extract_document_search_projection, project_document_state,
};
use tearleads_engine::sync::http::canonical_auth_origin;
use tearleads_engine::sync::ws_codec::parse_ws_server_message;

const SECRET_PASSWORD: &str = "FUZZ_SENTINEL_PASSWORD_9F3A";
const SECRET_OTP: &str = "FUZZ_SENTINEL_OTP_8C1E";
const SECRET_CVV: &str = "FUZZ_SENTINEL_CVV_7B2D";
const SECRET_CARD_NUM: &str = "FUZZ_SENTINEL_PAN_6A4C";
const SECRET_ENCAP_PK: &str = "FUZZ_SENTINEL_ENCAP_PK_5E9B";
const SECRET_ENV_ROW_VAL: &str = "FUZZ_SENTINEL_ENV_VAL_4D8A";
const SECRET_PASS_PROTECTED_VAL: &str = "FUZZ_SENTINEL_PROT_VAL_3C7F";

#[test]
fn fuzz_peer_id_and_base64_roundtrip() {
    bolero::check!().with_type::<Vec<u8>>().for_each(|bytes| {
        assert_ne!(derive_peer_id(bytes), 0);
        let encoded = encode_base64(bytes);
        assert_eq!(decode_base64(&encoded).unwrap(), *bytes);
    });
}

#[test]
fn fuzz_engine_url_date_and_timezone_helpers_never_panic() {
    bolero::check!().with_type::<String>().for_each(|input| {
        let _ = extract_url_host(input);
        let _ = is_valid_date_only(input);
        let _ = is_valid_iana_time_zone(input);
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
            let mut rows = Vec::new();
            match kind {
                "passcode" => {
                    raw.insert(
                        "password".to_owned(),
                        RawFieldValue::String(SECRET_PASSWORD.to_owned()),
                    );
                    raw.insert(
                        "otp".to_owned(),
                        RawFieldValue::String(SECRET_OTP.to_owned()),
                    );
                    let mut fields = BTreeMap::new();
                    fields.insert("name".to_owned(), "Secret Attr".to_owned());
                    fields.insert("value".to_owned(), SECRET_PASS_PROTECTED_VAL.to_owned());
                    fields.insert("protected".to_owned(), "true".to_owned());
                    rows.push(DocumentRow {
                        id: "r-prot".to_owned(),
                        fields,
                        created_by: String::new(),
                        created_at: String::new(),
                        updated_by: String::new(),
                        updated_at: String::new(),
                        updated_by_peer: None,
                        created_by_peer: None,
                        field_editors: BTreeMap::new(),
                    });
                }
                "credit_card" => {
                    raw.insert(
                        "cardNumber".to_owned(),
                        RawFieldValue::String(SECRET_CARD_NUM.to_owned()),
                    );
                    raw.insert(
                        "cvvCode".to_owned(),
                        RawFieldValue::String(SECRET_CVV.to_owned()),
                    );
                }
                "contact" => {
                    raw.insert(
                        "encapsulationPublicKey".to_owned(),
                        RawFieldValue::String(SECRET_ENCAP_PK.to_owned()),
                    );
                }
                "env_file" => {
                    let mut fields = BTreeMap::new();
                    fields.insert("key".to_owned(), "SECRET_KEY".to_owned());
                    fields.insert("value".to_owned(), SECRET_ENV_ROW_VAL.to_owned());
                    rows.push(DocumentRow {
                        id: "r-env".to_owned(),
                        fields,
                        created_by: String::new(),
                        created_at: String::new(),
                        updated_by: String::new(),
                        updated_at: String::new(),
                        updated_by_peer: None,
                        created_by_peer: None,
                        field_editors: BTreeMap::new(),
                    });
                }
                _ => {}
            }

            let state = project_document_state(kind, text, &raw, &rows);
            assert_ne!(state.title, "");
            if let Some(search) = extract_document_search_projection(&state, &[], &rows) {
                match kind {
                    "passcode" => {
                        assert!(!search.structured_text.contains(SECRET_PASSWORD));
                        assert!(!search.structured_text.contains(SECRET_OTP));
                        assert!(!search.structured_text.contains(SECRET_PASS_PROTECTED_VAL));
                    }
                    "credit_card" => {
                        assert!(!search.structured_text.contains(SECRET_CARD_NUM));
                        assert!(!search.structured_text.contains(SECRET_CVV));
                    }
                    "contact" => {
                        assert!(!search.structured_text.contains(SECRET_ENCAP_PK));
                    }
                    "env_file" => {
                        assert!(!search.structured_text.contains(SECRET_ENV_ROW_VAL));
                        assert_eq!(search.body_text, "");
                    }
                    _ => {}
                }
            }
            let _ = extract_document_calendar_projection(&state, &rows);
        });
}

pub(crate) fn check_encrypted_blob_envelope_and_tbu_decoder(bytes: &[u8]) {
    let crypto = PureRustBulkCrypto;
    let key = [0x42_u8; 32];
    let src = SliceBlobSource(bytes);
    if let Ok(parsed) = read_encrypted_blob_envelope(&src) {
        let _ = decrypt_blob_range(&src, &parsed, &crypto, &key, "ns", "k", 0, 0);
    }
    let _ = inspect_backup_manifest(&crypto, bytes, None);
    let _ = decode_backup_archive(&crypto, bytes, None);
}

#[test]
fn fuzz_encrypted_blob_envelope_and_tbu_v19_decoder_never_panic() {
    bolero::check!()
        .with_type::<Vec<u8>>()
        .for_each(|bytes| check_encrypted_blob_envelope_and_tbu_decoder(bytes));
}

pub(crate) fn check_ws_server_message_and_auth_origin(text: &str) {
    let _ = canonical_auth_origin(text);
    let _ = parse_ws_server_message(text);
}

#[test]
fn fuzz_ws_server_message_and_auth_origin_never_panic() {
    bolero::check!()
        .with_type::<String>()
        .for_each(|text| check_ws_server_message_and_auth_origin(text));
}

pub(crate) fn check_projection_and_document_sync_wire_decoders(text: &str) {
    use tearleads_engine::sync::document_sync_wire::{
        parse_document_sync_conflict, parse_document_sync_response, parse_pull_item_failure,
    };
    use tearleads_engine::sync::projections_wire::{
        HeldProjectionCitations, complete_served_access_manifest_bundle,
        compute_access_manifest_bundle_digest, compute_container_kek_level_digest,
        decode_container_writer_projections_batch, decode_document_writer_projections_batch,
    };

    if let Ok(val) = serde_json::from_str::<serde_json::Value>(text) {
        let _ = complete_served_access_manifest_bundle(&val);
        let _ = compute_container_kek_level_digest(&val);
        let _ = compute_access_manifest_bundle_digest(&val);
        let held = HeldProjectionCitations::default();
        let exp = vec!["fuzz-id".to_owned()];
        let _ = decode_container_writer_projections_batch(&val, &exp, &held);
        let _ = decode_document_writer_projections_batch(&val, &exp, &held);
        let _ = parse_document_sync_response(&val, "doc-fuzz", 10);
        let _ = parse_document_sync_conflict(Some("document_sync_peer_owned"), Some(&val));
        let _ = parse_pull_item_failure(&val);
    }
}

#[test]
fn fuzz_projection_and_document_sync_wire_decoders_never_panic() {
    bolero::check!()
        .with_type::<String>()
        .for_each(|text| check_projection_and_document_sync_wire_decoders(text));
}
