use std::collections::BTreeMap;

use loro::{CommitOptions, LoroDoc};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, add_document_attachments, initialize_document_kind,
    set_document_text, upsert_document_row, write_seed_tag, write_structured_fields,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector,
    encode_version_vector_counters, export_all_updates, export_full_history_snapshot,
    import_updates,
};
use crate::editing::{
    CreditedHistoryUpdate, DOCUMENTS_APP_KIND, DocumentAttributionInterval, DocumentHistoryViewer,
    DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager, EditingError,
    HistoryVerificationVerdict, MAX_BLAME_CHARACTER_COUNT, OpenDocumentSessionOptions,
    compute_document_blame_report, credit_document_history_updates, order_history_stops,
    order_history_stops_by_lamport, read_founding_update, read_local_founding_update_from_storage,
    verify_remote_history_against_local, verify_update_sequence_in_scratch,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

#[test]
fn history_viewer_causal_ordering_view_diff_and_hostile_clock_skew()
-> Result<(), Box<dyn std::error::Error>> {
    // Peer 10 writes at t=500; Peer 20 depends on Peer 10 but stamps hostile earlier t=100.
    let doc_a = create_document_with_peer_id(10)?;
    initialize_document_kind(&doc_a, "note")?;
    write_seed_tag(&doc_a, "seed-origin")?;
    set_document_text(&doc_a, "Hello 👋")?;
    doc_a.commit_with(CommitOptions::new().timestamp(500));
    let u1 = export_all_updates(&doc_a)?;

    let doc_b = create_document_with_peer_id(20)?;
    import_updates(&doc_b, &[u1.as_slice()])?;
    doc_b.get_text("text").insert_utf16(8, " world")?;
    doc_b.commit_with(CommitOptions::new().timestamp(100));
    let u2 = export_all_updates(&doc_b)?;

    let merged = LoroDoc::new();
    import_updates(&merged, &[u1.as_slice(), u2.as_slice()])?;

    // Causal DAG ordering MUST place peer 10 before peer 20 even though 100 < 500.
    let stops = order_history_stops(&merged)?;
    assert_eq!(stops.len(), 2);
    assert_eq!(stops.first().map(|s| s.peer_id), Some(10));
    assert_eq!(stops.get(1).map(|s| s.peer_id), Some(20));

    let lamport_stops = order_history_stops_by_lamport(&merged)?;
    assert_eq!(lamport_stops.len(), 2);
    assert_eq!(lamport_stops.first().map(|s| s.peer_id), Some(10));

    let mut viewer = DocumentHistoryViewer::from_doc(merged)?;
    let empty_view = viewer.view_at(-1)?;
    assert_eq!(empty_view.text, "");

    let v0 = viewer.view_at(0)?;
    assert_eq!(v0.text, "Hello 👋");
    assert_eq!(v0.seed_tag.as_deref(), Some("seed-origin"));

    // Hit LRU cache on repeat view_at(0).
    assert_eq!(viewer.view_at(0)?, v0);

    let v1 = viewer.view_at(1)?;
    assert_eq!(v1.text, "Hello 👋 world");

    let diff1 = viewer.diff_at(1)?;
    let text_diff = diff1.text.ok_or("expected text diff")?;
    // "Hello " (6) + "👋" (2 UTF-16 code units) = 8.
    assert_eq!(text_diff.start, 8);
    assert_eq!(text_diff.removed_length, 0);
    assert_eq!(text_diff.inserted_length, 6);

    // Out-of-range stop returns typed error.
    assert!(matches!(
        viewer.view_at(99),
        Err(EditingError::HistoryStopOutOfRange { .. })
    ));
    assert!(matches!(
        viewer.view_at(-2),
        Err(EditingError::HistoryStopOutOfRange { .. })
    ));
    Ok(())
}

#[test]
fn history_diff_tracks_fields_rows_and_attachments() -> Result<(), Box<dyn std::error::Error>> {
    let doc1 = create_document_with_peer_id(33)?;
    initialize_document_kind(&doc1, "contact")?;
    write_structured_fields(
        &doc1,
        &StringMap::from([("firstName".to_owned(), Some("Ada".to_owned()))]),
    )?;
    let attr = DocumentRowAttribution {
        user_id: "u1".to_owned(),
        at: "2026-04-01T00:00:00Z".to_owned(),
    };
    upsert_document_row(
        &doc1,
        "r1",
        &BTreeMap::from([("value".to_owned(), "ada@example.com".to_owned())]),
        &attr,
    )?;
    add_document_attachments(
        &doc1,
        &[DocumentAttachment {
            slot_id: "s1".to_owned(),
            name: "a.txt".to_owned(),
            mime_type: Some("text/plain".to_owned()),
            byte_length: 10,
            content_sha256: "11".repeat(32),
        }],
    )?;
    let u1 = export_all_updates(&doc1)?;

    // Second peer edits field, updates r1, adds r2, and replaces attachment s1.
    let doc2 = create_document_with_peer_id(34)?;
    import_updates(&doc2, &[u1.as_slice()])?;
    write_structured_fields(
        &doc2,
        &StringMap::from([("firstName".to_owned(), Some("Grace".to_owned()))]),
    )?;
    upsert_document_row(
        &doc2,
        "r1",
        &BTreeMap::from([("value".to_owned(), "grace@example.com".to_owned())]),
        &attr,
    )?;
    upsert_document_row(
        &doc2,
        "r2",
        &BTreeMap::from([("value".to_owned(), "+1-555-0100".to_owned())]),
        &attr,
    )?;
    add_document_attachments(
        &doc2,
        &[DocumentAttachment {
            slot_id: "s1".to_owned(),
            name: "a-v2.txt".to_owned(),
            mime_type: Some("text/plain".to_owned()),
            byte_length: 20,
            content_sha256: "22".repeat(32),
        }],
    )?;

    let mut viewer = DocumentHistoryViewer::from_doc(doc2)?;
    assert_eq!(viewer.stops().len(), 2);
    let diff = viewer.diff_at(1)?;
    assert!(diff.fields.contains(&"firstName".to_owned()));
    assert_eq!(diff.rows.added, vec!["r2".to_owned()]);
    assert_eq!(diff.rows.changed.len(), 1);
    assert_eq!(diff.rows.changed.first().map(|c| c.id.as_str()), Some("r1"));
    assert_eq!(diff.attachments.replaced, vec!["s1".to_owned()]);
    Ok(())
}

#[test]
fn founding_update_and_scratch_verification_match_ahead_and_forgery()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-verify");
    let mut conn = open_chacha_db(&dir, "verify.db", 0x21);
    let mut rng = TestRng(3);

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-v", 50, "2026-04-01T00:00:00Z");
    opts.document_kind = "note".to_owned();
    opts.create_if_missing = true;
    opts.initial_text = Some("Founding text".to_owned());
    opts.initial_seed_tag = Some("welcome-v1".to_owned());
    let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;

    // Founding update from uncompacted tail.
    let f1 = read_local_founding_update_from_storage(&mut conn, DOCUMENTS_APP_KIND, "doc-v")?
        .ok_or("missing founding update from tail")?;
    assert_eq!(f1.content.text, "Founding text");
    assert_eq!(f1.seed_tag.as_deref(), Some("welcome-v1"));

    // Apply a second edit and compact into a checkpoint; founding update still reflects stop 0.
    let _ = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-v",
        &DocumentSessionEdit::SetText {
            text: "Edited text".to_owned(),
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:01:00Z",
    )?;
    let live_doc = mgr.get("doc-v").ok_or("missing session")?.doc();
    let snap_bytes = export_full_history_snapshot(live_doc)?;
    let vv = encode_version_vector(live_doc);
    let saved = save_history_checkpoint_cas(
        &mut conn,
        &DocumentHistoryCheckpoint {
            app_kind: DOCUMENTS_APP_KIND.to_owned(),
            local_id: "doc-v".to_owned(),
            snapshot: encode_base64(&snap_bytes),
            end_version_vector: vv,
            revision: "rev-1".to_owned(),
            updated_at: "2026-04-01T00:02:00Z".to_owned(),
        },
        None,
    )?;
    assert!(saved);

    // Scratch verification of valid sequence.
    let doc_local = create_document_with_peer_id(50)?;
    initialize_document_kind(&doc_local, "note")?;
    set_document_text(&doc_local, "Genesis")?;
    doc_local.commit();
    let u_genesis = export_all_updates(&doc_local)?;

    let f_direct = read_founding_update(&u_genesis, Some("alice".to_owned()))?;
    assert_eq!(f_direct.content.text, "Genesis");
    assert_eq!(f_direct.writer_user_id.as_deref(), Some("alice"));

    let scratch = verify_update_sequence_in_scratch(&[u_genesis.as_slice()])?;
    assert_eq!(scratch.view.text, "Genesis");
    assert!(scratch.stop_count >= 1);

    // Exact match -> Verified (server_ahead == false).
    let exact = verify_remote_history_against_local(&doc_local, &[u_genesis.as_slice()])?;
    assert!(matches!(
        exact,
        HistoryVerificationVerdict::Verified {
            server_ahead: false,
            ..
        }
    ));

    // Remote has extra causal op from peer 60 -> Verified (server_ahead == true), local untouched!
    let remote_ahead = create_document_with_peer_id(60)?;
    import_updates(&remote_ahead, &[u_genesis.as_slice()])?;
    remote_ahead.get_text("text").insert(7, " + remote")?;
    remote_ahead.commit();
    let u_remote = export_all_updates(&remote_ahead)?;
    let ahead = verify_remote_history_against_local(&doc_local, &[u_remote.as_slice()])?;
    assert!(matches!(
        ahead,
        HistoryVerificationVerdict::Verified {
            server_ahead: true,
            ..
        }
    ));
    assert_eq!(doc_local.get_text("text").to_string(), "Genesis");

    // Forged history reusing peer 50 with different content -> Mismatch, local untouched!
    let forged = create_document_with_peer_id(50)?;
    initialize_document_kind(&forged, "note")?;
    set_document_text(&forged, "TAMPERED")?;
    forged.commit();
    let u_forged = export_all_updates(&forged)?;
    let verdict = verify_remote_history_against_local(&doc_local, &[u_forged.as_slice()])?;
    assert!(matches!(
        verdict,
        HistoryVerificationVerdict::Mismatch { .. }
    ));
    assert_eq!(doc_local.get_text("text").to_string(), "Genesis");
    Ok(())
}

fn build_multi_peer_blame_fixture()
-> Result<(LoroDoc, Vec<DocumentAttributionInterval>), Box<dyn std::error::Error>> {
    let doc_a = create_document_with_peer_id(100)?;
    initialize_document_kind(&doc_a, "todo_list")?;
    set_document_text(&doc_a, "Hi 👋 ")?;
    write_structured_fields(
        &doc_a,
        &StringMap::from([("title".to_owned(), Some("List".to_owned()))]),
    )?;
    upsert_document_row(
        &doc_a,
        "row-1",
        &BTreeMap::from([("title".to_owned(), "Buy milk".to_owned())]),
        &DocumentRowAttribution {
            user_id: "alice".to_owned(),
            at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )?;
    doc_a.commit();
    let a_end = doc_a.oplog_vv().get(&100).copied().unwrap_or(0);
    let u_a = export_all_updates(&doc_a)?;

    let doc_b = create_document_with_peer_id(200)?;
    import_updates(&doc_b, &[u_a.as_slice()])?;
    doc_b.get_text("text").insert(4, "Bob")?;
    write_structured_fields(
        &doc_b,
        &StringMap::from([("subtitle".to_owned(), Some("Team".to_owned()))]),
    )?;
    upsert_document_row(
        &doc_b,
        "row-1",
        &BTreeMap::from([("done".to_owned(), "true".to_owned())]),
        &DocumentRowAttribution {
            user_id: "bob".to_owned(),
            at: "2026-04-01T00:05:00Z".to_owned(),
        },
    )?;
    doc_b.commit();
    let b_end = doc_b.oplog_vv().get(&200).copied().unwrap_or(0);

    let doc_c = create_document_with_peer_id(300)?;
    import_updates(&doc_c, &[export_all_updates(&doc_b)?.as_slice()])?;
    write_structured_fields(
        &doc_c,
        &StringMap::from([("ambiguous".to_owned(), Some("x".to_owned()))]),
    )?;
    doc_c.commit();

    let segments = vec![
        DocumentAttributionInterval {
            peer_id: "100".to_owned(),
            start_counter: 0,
            end_counter: a_end,
            writer_user_id: "alice".to_owned(),
            writer_key_fingerprint: "fp-alice".to_owned(),
            authority_kind: "direct".to_owned(),
        },
        DocumentAttributionInterval {
            peer_id: "200".to_owned(),
            start_counter: 0,
            end_counter: b_end,
            writer_user_id: "bob".to_owned(),
            writer_key_fingerprint: "fp-bob".to_owned(),
            authority_kind: "direct".to_owned(),
        },
        DocumentAttributionInterval {
            peer_id: "300".to_owned(),
            start_counter: 0,
            end_counter: 5,
            writer_user_id: "carol".to_owned(),
            writer_key_fingerprint: "fp-carol".to_owned(),
            authority_kind: "direct".to_owned(),
        },
        DocumentAttributionInterval {
            peer_id: "300".to_owned(),
            start_counter: 5,
            end_counter: 10,
            writer_user_id: "dave".to_owned(),
            writer_key_fingerprint: "fp-dave".to_owned(),
            authority_kind: "direct".to_owned(),
        },
    ];
    Ok((doc_c, segments))
}

#[test]
fn blame_covers_text_emoji_fields_rows_ambiguous_peers_and_char_cap()
-> Result<(), Box<dyn std::error::Error>> {
    let (doc_c, segments) = build_multi_peer_blame_fixture()?;
    let report = compute_document_blame_report(&doc_c, &segments, MAX_BLAME_CHARACTER_COUNT)?;
    assert_eq!(report.document_kind, "todo_list");

    let tb = report.text_blame.ok_or("expected text blame")?;
    assert_eq!(tb.character_blame.unattributed_character_count, 0);
    assert!(
        tb.blame_ranges
            .iter()
            .any(|r| r.writer_user_id.as_deref() == Some("alice"))
    );
    assert!(
        tb.blame_ranges
            .iter()
            .any(|r| r.writer_user_id.as_deref() == Some("bob"))
    );

    let title_fb = report
        .field_blame
        .iter()
        .find(|f| f.field_key == "title")
        .ok_or("missing title field blame")?;
    assert_eq!(title_fb.writer_user_id.as_deref(), Some("alice"));
    let sub_fb = report
        .field_blame
        .iter()
        .find(|f| f.field_key == "subtitle")
        .ok_or("missing subtitle field blame")?;
    assert_eq!(sub_fb.writer_user_id.as_deref(), Some("bob"));
    // Ambiguous peer 300 MUST map to None on field blame!
    let amb_fb = report
        .field_blame
        .iter()
        .find(|f| f.field_key == "ambiguous")
        .ok_or("missing ambiguous field blame")?;
    assert!(amb_fb.writer_user_id.is_none());

    let row_b = report.row_blame.first().ok_or("missing row blame")?;
    assert_eq!(row_b.row_id, "row-1");
    assert_eq!(
        row_b.created_by.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("alice")
    );
    assert_eq!(
        row_b.updated_by.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("bob")
    );

    // Tight character cap suppresses prose blame cleanly without error.
    let capped = compute_document_blame_report(&doc_c, &segments, 2)?;
    assert!(capped.text_blame.is_none());
    Ok(())
}

#[test]
fn credit_history_updates_handles_overlaps_gaps_and_numeric_peer_ordering()
-> Result<(), Box<dyn std::error::Error>> {
    let mk = |id: &str,
              start: &[(&str, i32)],
              end: &[(&str, i32)]|
     -> Result<CreditedHistoryUpdate, Box<dyn std::error::Error>> {
        let s_map: BTreeMap<String, i32> = start.iter().map(|&(k, v)| (k.to_owned(), v)).collect();
        let e_map: BTreeMap<String, i32> = end.iter().map(|&(k, v)| (k.to_owned(), v)).collect();
        Ok(CreditedHistoryUpdate {
            created_at: format!("2026-11-25T00:00:0{}.000Z", id.len()),
            partial_end_version_vector: encode_version_vector_counters(&e_map)?,
            partial_start_version_vector: encode_version_vector_counters(&s_map)?,
            signed_at: "2026-11-25T00:00:00.000Z".to_owned(),
            update_id: id.to_owned(),
            writer_key_fingerprint: format!("{id}-key"),
            writer_user_id: format!("{id}-user"),
        })
    };

    assert_eq!(credit_document_history_updates(&[])?.len(), 0);
    assert_eq!(
        credit_document_history_updates(&[mk("noop", &[("99", 5)], &[("99", 5)])?])?.len(),
        0
    );

    // Overlapping relay + gap filling + zero-width span + numeric peer order ("11" before "222").
    let ranges = credit_document_history_updates(&[
        mk("a", &[], &[("222", 1)])?,
        mk("b", &[], &[("11", 2)])?,
        mk(
            "zero_width",
            &[("11", 2), ("333", 4)],
            &[("11", 2), ("333", 4)],
        )?,
        mk("relay", &[], &[("11", 4), ("222", 3)])?,
        mk("gap_hi", &[("11", 6)], &[("11", 8)])?,
        mk("fill", &[("11", 1)], &[("11", 9)])?,
    ])?;
    let summary: Vec<(&str, i32, i32, &str, &str)> = ranges
        .iter()
        .map(|r| {
            (
                r.peer_id.as_str(),
                r.start_counter,
                r.end_counter,
                r.update_id.as_str(),
                r.authority_kind,
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            ("11", 0, 2, "b", "direct"),
            ("11", 2, 4, "relay", "direct"),
            ("11", 4, 6, "fill", "direct"),
            ("11", 6, 8, "gap_hi", "direct"),
            ("11", 8, 9, "fill", "direct"),
            ("222", 0, 1, "a", "direct"),
            ("222", 1, 3, "relay", "direct"),
        ]
    );

    // Detached snapshot viewer opens empty and non-empty snapshots cleanly.
    let empty_viewer = DocumentHistoryViewer::open_from_snapshot_bytes(&[])?;
    assert_eq!(empty_viewer.stops(), []);

    let doc = create_document_with_peer_id(77)?;
    initialize_document_kind(&doc, "note")?;
    set_document_text(&doc, "Detached replay")?;
    doc.commit();
    let snap = export_full_history_snapshot(&doc)?;
    let mut viewer = DocumentHistoryViewer::open_from_snapshot_bytes(&snap)?;
    assert_eq!(viewer.stops().len(), 1);
    assert_eq!(viewer.view_at(0)?.text, "Detached replay");
    Ok(())
}
