use loro::{CommitOptions, LoroDoc};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, add_document_attachments, initialize_document_kind,
    set_document_text, upsert_document_row, write_seed_tag, write_structured_fields,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_all_updates,
    export_full_history_snapshot, import_updates,
};
use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentAttributionInterval, DocumentHistoryViewer,
    DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager, EditingError,
    HistoryVerificationVerdict, OpenDocumentSessionOptions, compute_document_blame_report,
    order_history_stops, order_history_stops_by_lamport, read_founding_update,
    read_local_founding_update_from_storage, verify_remote_history_against_local,
    verify_update_sequence_in_scratch,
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
        &StringMap::from([("value".to_owned(), "ada@example.com".to_owned())]),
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
        &StringMap::from([("value".to_owned(), "grace@example.com".to_owned())]),
        &attr,
    )?;
    upsert_document_row(
        &doc2,
        "r2",
        &StringMap::from([("value".to_owned(), "+1-555-0100".to_owned())]),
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
        &StringMap::from([("title".to_owned(), "Buy milk".to_owned())]),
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
        &StringMap::from([("done".to_owned(), "true".to_owned())]),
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
        &StringMap::from([("carolField".to_owned(), Some("c".to_owned()))]),
    )?;
    doc_c.commit();
    let carol_end = doc_c.oplog_vv().get(&300).copied().unwrap_or(0);
    write_structured_fields(
        &doc_c,
        &StringMap::from([("daveField".to_owned(), Some("d".to_owned()))]),
    )?;
    doc_c.commit();
    let dave_end = doc_c.oplog_vv().get(&300).copied().unwrap_or(0);
    write_structured_fields(
        &doc_c,
        &StringMap::from([("uncovered".to_owned(), Some("u".to_owned()))]),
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
            end_counter: carol_end,
            writer_user_id: "carol".to_owned(),
            writer_key_fingerprint: "fp-carol".to_owned(),
            authority_kind: "direct".to_owned(),
        },
        DocumentAttributionInterval {
            peer_id: "300".to_owned(),
            start_counter: carol_end,
            end_counter: dave_end,
            writer_user_id: "dave".to_owned(),
            writer_key_fingerprint: "fp-dave".to_owned(),
            authority_kind: "direct".to_owned(),
        },
    ];
    Ok((doc_c, segments))
}

#[test]
fn blame_covers_text_emoji_fields_rows_reused_peers_and_char_cap()
-> Result<(), Box<dyn std::error::Error>> {
    let (doc_c, segments) = build_multi_peer_blame_fixture()?;
    let report = compute_document_blame_report(&doc_c, &segments, &[], None)?;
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
    // Counter-exact oplog blame disambiguates Carol and Dave on reused peer 300,
    // while uncovered counters on the same peer remain None!
    let carol_fb = report
        .field_blame
        .iter()
        .find(|f| f.field_key == "carolField")
        .ok_or("missing carolField blame")?;
    assert_eq!(carol_fb.writer_user_id.as_deref(), Some("carol"));
    let dave_fb = report
        .field_blame
        .iter()
        .find(|f| f.field_key == "daveField")
        .ok_or("missing daveField blame")?;
    assert_eq!(dave_fb.writer_user_id.as_deref(), Some("dave"));
    let uncov_fb = report
        .field_blame
        .iter()
        .find(|f| f.field_key == "uncovered")
        .ok_or("missing uncovered field blame")?;
    assert!(uncov_fb.writer_user_id.is_none());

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

    // Optional caller character cap still suppresses prose blame cleanly.
    let capped = compute_document_blame_report(&doc_c, &segments, &[], Some(2))?;
    assert!(capped.text_blame.is_none());
    Ok(())
}

#[test]
fn blame_resolves_counter_exact_fields_and_rows_across_baseline_peer_boundary()
-> Result<(), Box<dyn std::error::Error>> {
    let (doc_c, mut segments) = build_multi_peer_blame_fixture()?;
    // Drop peer 100's verified interval to simulate unindexed pre-v36 ops on peer 100,
    // leaving only peer 200 and peer 300 covered.
    segments.retain(|s| s.peer_id != "100");
    let baseline = vec!["100".to_owned()];
    let report = compute_document_blame_report(&doc_c, &segments, &baseline, None)?;

    // Uncovered pre-v36 ops on peer 100 resolve to None, while covered peers resolve.
    let title_fb = report
        .field_blame
        .iter()
        .find(|f| f.field_key == "title")
        .ok_or("missing title field blame")?;
    assert!(title_fb.writer_user_id.is_none());
    let sub_fb = report
        .field_blame
        .iter()
        .find(|f| f.field_key == "subtitle")
        .ok_or("missing subtitle field blame")?;
    assert_eq!(sub_fb.writer_user_id.as_deref(), Some("bob"));

    let row_b = report.row_blame.first().ok_or("missing row blame")?;
    assert!(row_b.created_by.is_none());
    assert_eq!(
        row_b.updated_by.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("bob")
    );
    assert!(
        row_b
            .field_blame
            .iter()
            .all(|cell| cell.writer_user_id.as_deref() != Some("alice"))
    );
    let tb = report.text_blame.ok_or("expected text blame")?;
    assert!(tb.character_blame.unattributed_character_count > 0);
    assert!(
        tb.blame_ranges
            .iter()
            .any(|r| r.writer_user_id.as_deref() == Some("bob"))
    );
    Ok(())
}
