#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, add_document_attachments, delete_document_row,
    initialize_document_kind, list_document_attachments, list_document_rows,
    list_recorded_attachment_slot_ids, read_document_kind, read_document_text, read_seed_tag,
    remove_document_attachments, serialize_document_attachment_names, set_document_text,
    to_projector_rows, upsert_document_row, write_seed_tag, write_structured_fields,
};
use crate::crdt::{
    EngineCrdtError, ImportBlobMode, ImportKind, create_document, create_document_with_peer_id,
    decode_base64, derive_peer_id, empty_version_vector, encode_base64, encode_version_vector,
    encode_version_vector_counters, export_all_updates, export_full_history_snapshot,
    export_updates_since, get_import_blob_metadata, import_snapshot, import_updates,
    list_version_vector_spans, merge_version_vectors, satisfies_version_vector,
    version_vectors_equal,
};
use crate::projectors::{extract_document_search_projection, project_loro_document};

// Ground-truth vectors produced by JS `@tearleads/loro` (`loro-crdt@1.19.1`).
const JS_INTEROP_SEED: &[u8] = b"tearleads-interop-seed-1";
const JS_PEER_ID: u64 = 9_102_536_426_332_257_683;
const JS_V1: &str = "AZP72bTwlK2pflo=";
const JS_V2: &str = "AZP72bTwlK2pflw=";
const JS_SNAP_V1_B64: &str = "bG9ybwAAAAAAAAAAAAAAAG83/IwAA4QCAABMT1JPAAQiTRhgQIJJAgAA9gEBk/vZtPCUral+WAACAHZ2EADQWgAMAH5StKcGln2TAAEA8AEtAC0BEAGTfZYGp7RSfgEBFADwAwAJAZiNx7ENAAEAJAcEAQAAKgUAYCwEAQIALgoAsDAEAAAAPgQBAQAyCgDzFEr2AQRraW5kDXNjaGVtYVZlcnNpb24JZmlyc3ROYW1lCGxhCQDwh2JpcnRoZGF5BnVzZXJJZBZlbmNhcHN1bGF0aW9uUHVibGljS2V5BmlzU2VsZhFhdHRhY2htZW50OnNsb3QtMQ1jb250ZW50U2hhMjU2BG5hbWUKYnl0ZUxlbmd0aAhtaW1lVHlwZQVvcmRlcgNAaWQKQGNyZWF0ZWRCeQpAY3JlYXRlZEF0CkB1cGRhdGVkQnkKQHVwZCEAkUF0CnJlY29yZEEA8wx2YWx1ZQhtZXRhZGF0YQZmaWVsZHMEdGV4dAeDAPEqBHJvd3MALgEEDgQAAQIKAAYCCAAEAgwADgEADgIDDRAKAgMZHAwCBhALAQUcCwYQAQEXHAEAnwIFQQDwE2FjdAMBBQNBZGEFCExvdmVsYWNlBQoxODE1LTEyLTEwBQghAf8hLWFkYQUJc2VjcmV0LXBrBQExF0FuYWx5dGljYWwgRW5naW5lIG5vdGVzCQAFQGFhAgAr8AoFDHBvcnRyYWl0LnBuZwOAEAUJaW1hZ2UvDgCnAAcBCQAFA3ItMZsA8QAUMjAyNi0wMS0wMVQwMDoDAB9aIAAO1QVlbWFpbAUVYWRhQGHPACEuZc8AgAAACwAbAAMAAAAAALAOGAYBAAAABQAAAAIAZnIBDAB+UrSnBpZ9kwAAAAB5XcV+YQIAAI8CAABMT1JPAAQiTRhgQIJPAgAA8wAAAgEAB2NvbnRlbnQBBQ0KAJ9TaGEyNTYEQGEBACzwSQhtaW1lVHlwZQQJaW1hZ2UvcG5nCmJ5dGVMZW5ndGgDgCAEbmFtZQQMcG9ydHJhaXQucG5nBW9yZGVyAwAAAZN9lgantFJ+ACIAIAAjACEAJAkEACUAAAC2AP8SBHJvd3MCBwpAdXBkYXRlZEJ5BAh1c2VyLWFkYQpAY3JlFQAG8QNBdAQUMjAyNi0wMS0wMVQwMDoDAPECWgNAaWQEA3ItMQpyZWNvcmS5APUUBWVtYWlsBXZhbHVlBBVhZGFAYW5hbHl0aWNhbC5lbmdpbmWDAA9ZAAUHygDzKSgAJwAmACoAKQArACwACACABmZpZWxkcwABAAYJZmlyc3ROYW1lBANBZGEGaXNTZWxmBAExCGxhGACgCExvdmVsYWNlBusAJklk8wD3KBZlbmNhcHN1bGF0aW9uUHVibGljS2V5BAlzZWNyZXQtcGsIYmlydGhkYXkECjE4MTUtMTItMTCbAPQABAAGAAIABwADAAUACQCAFgL3FAABAAERYXR0YWNobWVudDpzbG90LTEHAZP72bTwlK2pfj4BRQDxCR8ACgCACG1ldGFkYXRhAAEAAgRraW5kBE4A9wRhY3QNc2NoZW1hVmVyc2lvbgMCGwEQAAQBIQCB2AFHAQEAAWMAJUoBYgD1CgEDAgEAAgFKAgEAAAYAggR0ZXh0AgEAF0GWASEgRZYBZSBub3RlczgAIQMEOAAREAYA8AQuAAAAAK8AfQEWAlECjgK8AgcAAAAAAA7fhisBAAAABQAAAA0AAJN9lgantFJ+HwAAAAEGAIIEdGV4dLY2805nAgAAAAAAAA==";
const JS_DELTA_V1_V2_B64: &str = "bG9ybwAAAAAAAAAAAAAAAL+2rlQABFUtAS0BAREBk32WBqe0Un4AAQEAAAAAAAkBmI3HsQ0AAQAGAQQBAAACEAhuaWNrbmFtZQZmaWVsZHMADgEEAgEAAgEAAgELAgEBAAoFCENvdW50ZXNz";

#[test]
fn js_loro_1_19_1_snapshot_and_incremental_update_round_trip_in_rust() {
    assert_eq!(derive_peer_id(JS_INTEROP_SEED), JS_PEER_ID);

    let snap_bytes = decode_base64(JS_SNAP_V1_B64).unwrap();
    let meta = get_import_blob_metadata(&snap_bytes).unwrap();
    assert_eq!(meta.mode, ImportBlobMode::Snapshot);
    assert!(
        version_vectors_equal(
            Some(&meta.partial_start_version_vector),
            Some(&empty_version_vector())
        )
        .unwrap()
    );
    assert_eq!(meta.partial_end_version_vector, JS_V1);

    let doc = create_document(b"rust-reader-peer").unwrap();
    import_snapshot(&doc, &snap_bytes).unwrap();
    assert_eq!(encode_version_vector(&doc), JS_V1);

    let state_v1 = project_loro_document(&doc);
    assert_eq!(state_v1.document_kind, "contact");
    assert_eq!(state_v1.title, "Ada Lovelace");
    assert_eq!(state_v1.text, "Analytical Engine notes");
    assert_eq!(state_v1.field_validation_issues.len(), 0);

    let attachments = list_document_attachments(&doc);
    assert_eq!(attachments.len(), 1);
    assert_eq!(attachments[0].name, "portrait.png");
    assert_eq!(attachments[0].byte_length, 2048);
    assert_eq!(attachments[0].mime_type.as_deref(), Some("image/png"));

    let rows = list_document_rows(&doc);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "r-1");
    assert_eq!(rows[0].updated_by_peer, Some(JS_PEER_ID));
    assert_eq!(
        rows[0].fields.get("value").map(String::as_str),
        Some("ada@analytical.engine")
    );

    let projector_rows = to_projector_rows(&rows);
    let search = extract_document_search_projection(
        &state_v1,
        &["portrait.png".to_owned()],
        &projector_rows,
    )
    .unwrap();
    assert!(search.structured_text.contains("Ada"));
    assert!(search.structured_text.contains("ada@analytical.engine"));
    assert!(!search.structured_text.contains("secret-pk"));
    assert!(!search.structured_text.contains("user-ada"));
    assert!(!search.structured_text.contains("email"));

    let delta_bytes = decode_base64(JS_DELTA_V1_V2_B64).unwrap();
    import_updates(&doc, &[delta_bytes]).unwrap();
    assert_eq!(encode_version_vector(&doc), JS_V2);
    let state_v2 = project_loro_document(&doc);
    assert_eq!(state_v2.title, "Countess");

    // Re-exporting from Rust yields a full-history snapshot readable by a fresh peer.
    let reexported = export_full_history_snapshot(&doc).unwrap();
    let clone = create_document(b"another-peer").unwrap();
    import_snapshot(&clone, &reexported).unwrap();
    assert_eq!(encode_version_vector(&clone), JS_V2);
    assert_eq!(project_loro_document(&clone).title, "Countess");
}

#[test]
fn implicit_note_kind_creates_no_ops_and_document_shape_mutators_work() {
    let doc = create_document(b"shape-test").unwrap();
    let vv0 = encode_version_vector(&doc);
    initialize_document_kind(&doc, "note").unwrap();
    assert_eq!(encode_version_vector(&doc), vv0);
    assert_eq!(read_document_kind(&doc), "note");

    set_document_text(&doc, "  First Line\nSecond line").unwrap();
    assert_eq!(read_document_text(&doc), "  First Line\nSecond line");
    assert_eq!(project_loro_document(&doc).title, "First Line");

    write_seed_tag(&doc, "seed-v1").unwrap();
    assert_eq!(read_seed_tag(&doc).as_deref(), Some("seed-v1"));

    let sha = "b".repeat(64);
    add_document_attachments(
        &doc,
        &[DocumentAttachment {
            content_sha256: sha.clone(),
            slot_id: "slot-a".to_owned(),
            name: "Report.PDF".to_owned(),
            byte_length: 1024,
            mime_type: Some("application/pdf".to_owned()),
        }],
    )
    .unwrap();
    assert_eq!(list_recorded_attachment_slot_ids(&doc), vec!["slot-a"]);
    let names_json = serialize_document_attachment_names(&doc);
    assert_eq!(
        names_json,
        format!(r#"{{"{sha}:slot-a":{{"name":"Report.PDF","search":"report.pdf"}}}}"#)
    );
    remove_document_attachments(&doc, &["slot-a"]).unwrap();
    assert_eq!(list_document_attachments(&doc).len(), 0);

    let mut row_fields = tearleads_core::canonical::StringMap::new();
    row_fields.insert("key".to_owned(), "API_KEY".to_owned());
    row_fields.insert("value".to_owned(), "s3cr3t".to_owned());
    let attr = DocumentRowAttribution {
        user_id: "u1".to_owned(),
        at: "2026-01-01T00:00:00Z".to_owned(),
    };
    upsert_document_row(&doc, "row-1", &row_fields, &attr).unwrap();
    assert_eq!(list_document_rows(&doc).len(), 1);
    assert!(delete_document_row(&doc, "row-1").unwrap());
    assert!(!delete_document_row(&doc, "row-1").unwrap());

    // Deleting an absent structured field key must be a no-op (no Loro ops created).
    let vv_before = encode_version_vector(&doc);
    let mut noop_delete = StringMap::new();
    noop_delete.insert("neverExisted".to_owned(), None);
    write_structured_fields(&doc, &noop_delete).unwrap();
    assert_eq!(encode_version_vector(&doc), vv_before);
}

#[test]
fn version_vector_ops_reused_op_id_and_unresolved_dependencies_are_typed() {
    let doc_a = create_document_with_peer_id(42).unwrap();
    set_document_text(&doc_a, "alpha").unwrap();
    let v1 = encode_version_vector(&doc_a);
    set_document_text(&doc_a, "alpha beta").unwrap();
    let delta_2 = export_updates_since(&doc_a, Some(&v1)).unwrap();
    let v2 = encode_version_vector(&doc_a);

    assert!(satisfies_version_vector(Some(&v2), &v1).unwrap());
    assert!(!satisfies_version_vector(Some(&v1), &v2).unwrap());
    assert_eq!(merge_version_vectors(&[&v1, &v2]).unwrap(), v2);

    let spans = list_version_vector_spans(&v1, &v2).unwrap();
    assert_eq!(spans.len(), 1);
    assert_eq!(spans[0].peer_id, "42");
    assert!(spans[0].end_counter > spans[0].start_counter);

    let mut counters = tearleads_core::canonical::StringMap::new();
    counters.insert("42".to_owned(), spans[0].end_counter);
    assert_eq!(encode_version_vector_counters(&counters).unwrap(), v2);
    assert_eq!(decode_base64(&encode_base64(b"hello")).unwrap(), b"hello");

    // Importing delta_2 alone without v1 leaves unresolved pending dependencies.
    let empty_doc = create_document_with_peer_id(99).unwrap();
    assert!(matches!(
        import_updates(&empty_doc, &[delta_2]),
        Err(EngineCrdtError::UnresolvedDependencies {
            kind: ImportKind::Updates
        })
    ));

    // Two distinct writers sharing peer_id 77 with divergent ops trigger ReusedOperationId.
    let w1 = create_document_with_peer_id(77).unwrap();
    let mut f1 = StringMap::new();
    f1.insert("k".to_owned(), Some("v1".to_owned()));
    write_structured_fields(&w1, &f1).unwrap();
    let w2 = create_document_with_peer_id(77).unwrap();
    let mut f2 = StringMap::new();
    f2.insert("k".to_owned(), Some("v2-conflict".to_owned()));
    write_structured_fields(&w2, &f2).unwrap();
    let conflict_bytes = export_all_updates(&w2).unwrap();
    assert!(matches!(
        import_updates(&w1, &[conflict_bytes]),
        Err(EngineCrdtError::ReusedOperationId(reused)) if reused.peer_id == 77
    ));
}

#[test]
fn an_update_matches_only_the_version_bounds_it_was_made_with() {
    let update = decode_base64(JS_DELTA_V1_V2_B64).unwrap();
    let meta = get_import_blob_metadata(&update).unwrap();
    assert!(meta.has_bounds(JS_V1, JS_V2, JS_V1));

    let none = empty_version_vector();
    for other in [none.as_str(), "", "not a version vector"] {
        assert!(!meta.has_bounds(other, JS_V2, JS_V1), "start {other:?}");
        assert!(!meta.has_bounds(JS_V1, other, JS_V1), "end {other:?}");
        assert!(
            !meta.has_bounds(JS_V1, JS_V2, other),
            "dependency {other:?}"
        );
    }
    assert!(!meta.has_bounds(JS_V2, JS_V2, JS_V1));
    assert!(!meta.has_bounds(JS_V1, JS_V1, JS_V1));
    assert!(!meta.has_bounds(JS_V1, JS_V2, JS_V2));
}
