use loro::{CommitOptions, LoroDoc};
use tearleads_client::repos::history::save_history_checkpoint_cas;
use tearleads_core::canonical::StringMap;

use super::session_fixture::{EditingDevice, TestResult, checkpoint, file, note_in, set_text};
use crate::crdt::document_shape::{
    DocumentRowAttribution, add_document_attachments, initialize_document_kind, set_document_text,
    upsert_document_row, write_seed_tag, write_structured_fields,
};
use crate::crdt::{
    create_document_with_peer_id, encode_version_vector, export_all_updates,
    export_full_history_snapshot, import_updates,
};
use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentAttributionInterval, DocumentBlameReport, DocumentHistoryViewer,
    DocumentTextBlameSummary, EditingError, compare_local_and_signed_docs,
    compute_document_blame_report, order_history_stops, read_founding_update,
    read_local_founding_update_from_storage,
};

#[test]
fn history_viewer_causal_ordering_view_diff_and_hostile_clock_skew() -> TestResult {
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

    // Without a dependency the recorded time decides, not the peer's number.
    let doc_c = create_document_with_peer_id(30)?;
    doc_c.get_text("text").insert(0, "Earlier")?;
    doc_c.commit_with(CommitOptions::new().timestamp(200));
    import_updates(&doc_c, &[u1.as_slice()])?;
    let peers: Vec<_> = order_history_stops(&doc_c)?
        .iter()
        .map(|s| s.peer_id)
        .collect();
    assert_eq!(peers, [30, 10]);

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
fn history_diff_tracks_fields_rows_and_attachments() -> TestResult {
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
    add_document_attachments(&doc1, &[file("s1", "a.txt", "text/plain", 10, "11")])?;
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
    add_document_attachments(&doc2, &[file("s1", "a-v2.txt", "text/plain", 20, "22")])?;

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
fn founding_update_and_scratch_verification_match_ahead_and_forgery() -> TestResult {
    let mut dev = EditingDevice::new("editing-verify", 3, &[])?;
    let mut opts = note_in("c-1", "doc-v", 50, "Founding text");
    opts.initial_seed_tag = Some("welcome-v1".to_owned());
    let _ = dev.open(&opts)?;

    // Founding update from uncompacted tail.
    let f1 = read_local_founding_update_from_storage(&mut dev.conn, DOCUMENTS_APP_KIND, "doc-v")?
        .ok_or("missing founding update from tail")?;
    assert_eq!(f1.content.text, "Founding text");
    assert_eq!(f1.seed_tag.as_deref(), Some("welcome-v1"));

    // Apply a second edit and compact into a checkpoint; founding update still reflects stop 0.
    let _ = dev.save("doc-v", &set_text("Edited text"), "2026-04-01T00:01:00Z")?;
    let live_doc = dev.mgr.get("doc-v").ok_or("missing session")?.doc();
    let snap_bytes = export_full_history_snapshot(live_doc)?;
    let vv = encode_version_vector(live_doc);
    let saved = save_history_checkpoint_cas(
        &mut dev.conn,
        &checkpoint(DOCUMENTS_APP_KIND, "doc-v", &snap_bytes, &vv, "rev-1"),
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

    // The signed history is what its updates give in a document of their own.
    let against = |updates: &[u8]| -> TestResult<_> {
        let signed = LoroDoc::new();
        import_updates(&signed, &[updates])?;
        let compared = compare_local_and_signed_docs(&doc_local, &signed);
        Ok((compared.matches, compared.server_ahead))
    };

    // The same history on both sides.
    assert_eq!(against(&u_genesis)?, (true, false));

    // The server has one more change, from peer 60. The local document stays as it is.
    let remote_ahead = create_document_with_peer_id(60)?;
    import_updates(&remote_ahead, &[u_genesis.as_slice()])?;
    remote_ahead.get_text("text").insert(7, " + remote")?;
    remote_ahead.commit();
    let u_remote = export_all_updates(&remote_ahead)?;
    assert_eq!(against(&u_remote)?, (true, true));
    assert_eq!(doc_local.get_text("text").to_string(), "Genesis");

    // A forged history has other changes under the same IDs of peer 50.
    let forged = create_document_with_peer_id(50)?;
    initialize_document_kind(&forged, "note")?;
    set_document_text(&forged, "TAMPERED")?;
    forged.commit();
    let u_forged = export_all_updates(&forged)?;
    assert!(!against(&u_forged)?.0);
    assert_eq!(doc_local.get_text("text").to_string(), "Genesis");
    Ok(())
}

fn build_multi_peer_blame_fixture() -> TestResult<(LoroDoc, Vec<DocumentAttributionInterval>)> {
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

    let wrote =
        |peer_id: &str, writer: &str, counters: std::ops::Range<i32>| DocumentAttributionInterval {
            peer_id: peer_id.to_owned(),
            start_counter: counters.start,
            end_counter: counters.end,
            writer_user_id: writer.to_owned(),
            writer_key_fingerprint: format!("fp-{writer}"),
            authority_kind: "direct".to_owned(),
        };
    let segments = vec![
        wrote("100", "alice", 0..a_end),
        wrote("200", "bob", 0..b_end),
        wrote("300", "carol", 0..carol_end),
        wrote("300", "dave", carol_end..dave_end),
    ];
    Ok((doc_c, segments))
}

/// Who wrote the value that the field `key` has now.
fn field_writer<'a>(report: &'a DocumentBlameReport, key: &str) -> TestResult<Option<&'a str>> {
    let field = report.field_blame.iter().find(|f| f.field_key == key);
    Ok(field
        .ok_or(format!("no blame for {key}"))?
        .writer_user_id
        .as_deref())
}

fn wrote_text(blame: &DocumentTextBlameSummary, user_id: &str) -> bool {
    let mut ranges = blame.blame_ranges.iter();
    ranges.any(|range| range.writer_user_id.as_deref() == Some(user_id))
}

#[test]
fn blame_covers_text_emoji_fields_rows_reused_peers_and_char_cap() -> TestResult {
    let (doc_c, segments) = build_multi_peer_blame_fixture()?;
    let report = compute_document_blame_report(&doc_c, &segments, None)?;
    assert_eq!(report.document_kind, "todo_list");

    let tb = report.text_blame.as_ref().ok_or("expected text blame")?;
    assert_eq!(tb.character_blame.unattributed_character_count, 0);
    assert!(wrote_text(tb, "alice"));
    assert!(wrote_text(tb, "bob"));

    assert_eq!(field_writer(&report, "title")?, Some("alice"));
    assert_eq!(field_writer(&report, "subtitle")?, Some("bob"));
    // Counter-exact oplog blame disambiguates Carol and Dave on reused peer 300,
    // while uncovered counters on the same peer remain None!
    assert_eq!(field_writer(&report, "carolField")?, Some("carol"));
    assert_eq!(field_writer(&report, "daveField")?, Some("dave"));
    assert_eq!(field_writer(&report, "uncovered")?, None);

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
    let capped = compute_document_blame_report(&doc_c, &segments, Some(2))?;
    assert!(capped.text_blame.is_none());
    Ok(())
}

#[test]
fn blame_resolves_counter_exact_fields_and_rows_with_uncovered_peer_ops() -> TestResult {
    let (doc_c, mut segments) = build_multi_peer_blame_fixture()?;
    // Drop peer 100's verified interval to exercise unattributed ops on peer 100
    // while peers 200 and 300 remain covered.
    segments.retain(|s| s.peer_id != "100");
    let report = compute_document_blame_report(&doc_c, &segments, None)?;

    // Uncovered ops on peer 100 resolve to None, while covered peers resolve.
    assert_eq!(field_writer(&report, "title")?, None);
    assert_eq!(field_writer(&report, "subtitle")?, Some("bob"));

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
    let tb = report.text_blame.as_ref().ok_or("expected text blame")?;
    assert!(tb.character_blame.unattributed_character_count > 0);
    assert!(wrote_text(tb, "bob"));
    Ok(())
}
