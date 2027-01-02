use loro::cursor::Side;
use loro::{CommitOptions, LoroDoc};
use tearleads_core::canonical::StringMap;

use super::session_fixture::TestResult;
use crate::crdt::document_shape::{
    DocumentRowAttribution, delete_document_row, initialize_document_kind, set_document_text,
    upsert_document_row, write_structured_fields,
};
use crate::crdt::{create_document_with_peer_id, export_all_updates, import_updates};
use crate::editing::blame::OpIdResolver;
use crate::editing::blame_text::TextBlameAccumulator;
use crate::editing::{
    DocumentAttributionInterval, DocumentTextBlameSummary, compute_document_blame_report,
    inspect_deleted_regions, inspect_deleted_rows, inspect_field_history, inspect_row_history,
    summarize_text_blame_from_doc,
};

fn seg(peer: &str, start: i32, end: i32, user: &str) -> DocumentAttributionInterval {
    DocumentAttributionInterval {
        peer_id: peer.to_owned(),
        start_counter: start,
        end_counter: end,
        writer_user_id: user.to_owned(),
        writer_key_fingerprint: format!("fp-{user}"),
        authority_kind: "direct".to_owned(),
    }
}

fn upsert_cell(
    doc: &LoroDoc,
    row_id: &str,
    key: &str,
    val: &str,
    user: &str,
    at: &str,
) -> TestResult {
    upsert_document_row(
        doc,
        row_id,
        &StringMap::from([(key.to_owned(), val.to_owned())]),
        &DocumentRowAttribution {
            user_id: user.to_owned(),
            at: at.to_owned(),
        },
    )?;
    Ok(())
}

/// The blame of every character on its own, each looked up by its cursor.
fn naive_char_blame(
    doc: &LoroDoc,
    segments: &[DocumentAttributionInterval],
) -> TestResult<DocumentTextBlameSummary> {
    let text = doc.get_text("text");
    let resolver = OpIdResolver::new(segments);
    let mut blame = TextBlameAccumulator::new();
    for (idx, ch) in text.to_string().chars().enumerate() {
        let cursor = text.get_cursor(idx, Side::Right).ok_or("missing cursor")?;
        let id = cursor.id.ok_or("missing op id")?;
        let writer = resolver.resolve(&id.peer.to_string(), id.counter);
        blame.push_span(idx, 1, &ch.to_string(), writer);
    }
    Ok(blame.finish())
}

#[test]
fn span_text_blame_matches_naive_char_scan_across_emoji_interleaving_and_splits() -> TestResult {
    // Adversarial case: peer 10 inserts "a", writes a map key (counter bump),
    // peer 20 inserts "👋X", peer 10 inserts "c" right after "👋X", plus
    // mid-word deletions and a single peer run split across two attribution spans.
    let doc_a = create_document_with_peer_id(10)?;
    initialize_document_kind(&doc_a, "note")?;
    doc_a.get_text("text").insert(0, "Alpha🎉Beta")?;
    doc_a.commit();
    let a1 = doc_a.oplog_vv().get(&10).copied().unwrap_or(0);
    // Split peer 10's text run across two spans by recording a mid-run boundary.
    let split_counter = a1 - 4;
    write_structured_fields(
        &doc_a,
        &StringMap::from([("k".to_owned(), Some("v".to_owned()))]),
    )?;
    doc_a.commit();
    let alice_updates = export_all_updates(&doc_a)?;

    let doc_b = create_document_with_peer_id(20)?;
    import_updates(&doc_b, &[alice_updates.as_slice()])?;
    doc_b.get_text("text").insert(6, "👋Mid")?;
    doc_b.get_text("text").delete(2, 2)?;
    doc_b.commit();
    let b1 = doc_b.oplog_vv().get(&20).copied().unwrap_or(0);
    let bob_updates = export_all_updates(&doc_b)?;

    import_updates(&doc_a, &[bob_updates.as_slice()])?;
    doc_a.get_text("text").insert(8, "ΩTail")?;
    doc_a.commit();
    let a2 = doc_a.oplog_vv().get(&10).copied().unwrap_or(0);

    let segments = vec![
        seg("10", 0, split_counter, "alice-early"),
        seg("10", split_counter, a1, "alice-late"),
        seg("10", a1, a2, "alice-tail"),
        seg("20", 0, b1, "bob"),
    ];

    let span_summary =
        summarize_text_blame_from_doc(&doc_a, &segments, None)?.ok_or("expected text blame")?;
    assert_eq!(span_summary, naive_char_blame(&doc_a, &segments)?);
    Ok(())
}

#[test]
fn span_text_blame_handles_over_100k_multi_writer_prose_without_cap() -> TestResult {
    let chunk_a = "Alice writes a long paragraph with emoji 🚀 and accents é.\n".repeat(1_000);
    let chunk_b = "Bob appends another long section with CJK 日本語 text.\n".repeat(1_000);
    let expected_chars = chunk_a.chars().count() + chunk_b.chars().count();
    assert!(expected_chars > 100_000);

    let doc_a = create_document_with_peer_id(101)?;
    initialize_document_kind(&doc_a, "note")?;
    set_document_text(&doc_a, &chunk_a)?;
    doc_a.commit();
    let a_end = doc_a.oplog_vv().get(&101).copied().unwrap_or(0);
    let u_a = export_all_updates(&doc_a)?;

    let doc_b = create_document_with_peer_id(202)?;
    import_updates(&doc_b, &[u_a.as_slice()])?;
    doc_b
        .get_text("text")
        .insert(chunk_a.chars().count(), &chunk_b)?;
    doc_b.commit();
    let b_end = doc_b.oplog_vv().get(&202).copied().unwrap_or(0);

    let segments = vec![seg("101", 0, a_end, "alice"), seg("202", 0, b_end, "bob")];
    let report = compute_document_blame_report(&doc_b, &segments, None)?;
    let tb = report.text_blame.ok_or("expected unbounded text blame")?;
    assert_eq!(tb.character_blame.total_character_count, expected_chars);
    assert_eq!(tb.character_blame.unattributed_character_count, 0);
    assert_eq!(tb.blame_ranges.len(), 2);
    assert_eq!(tb.blame_ranges[0].writer_user_id.as_deref(), Some("alice"));
    assert_eq!(tb.blame_ranges[1].writer_user_id.as_deref(), Some("bob"));
    Ok(())
}

fn build_row_recreate_fixture() -> TestResult<(LoroDoc, Vec<DocumentAttributionInterval>)> {
    let doc_a = create_document_with_peer_id(11)?;
    initialize_document_kind(&doc_a, "contact")?;
    write_structured_fields(
        &doc_a,
        &StringMap::from([("firstName".to_owned(), Some("Ada".to_owned()))]),
    )?;
    upsert_cell(
        &doc_a,
        "row-1",
        "email",
        "ada@v1",
        "alice",
        "2026-04-01T00:00:00Z",
    )?;
    doc_a.commit_with(CommitOptions::new().timestamp(100));
    let a1 = doc_a.oplog_vv().get(&11).copied().unwrap_or(0);
    let alice_updates = export_all_updates(&doc_a)?;

    let doc_b = create_document_with_peer_id(22)?;
    import_updates(&doc_b, &[alice_updates.as_slice()])?;
    write_structured_fields(
        &doc_b,
        &StringMap::from([("firstName".to_owned(), Some("Grace".to_owned()))]),
    )?;
    upsert_cell(
        &doc_b,
        "row-1",
        "email",
        "grace@v2",
        "bob",
        "2026-04-01T00:05:00Z",
    )?;
    doc_b.commit_with(CommitOptions::new().timestamp(200));
    let _ = delete_document_row(&doc_b, "row-1")?;
    write_structured_fields(&doc_b, &StringMap::from([("firstName".to_owned(), None)]))?;
    doc_b.commit_with(CommitOptions::new().timestamp(300));
    let b_end = doc_b.oplog_vv().get(&22).copied().unwrap_or(0);
    let bob_updates = export_all_updates(&doc_b)?;

    // Peer 33 recreates row-1 with a brand new ContainerID.
    let doc_c = create_document_with_peer_id(33)?;
    import_updates(&doc_c, &[bob_updates.as_slice()])?;
    upsert_cell(
        &doc_c,
        "row-1",
        "email",
        "carol@v3",
        "carol",
        "2026-04-01T00:10:00Z",
    )?;
    doc_c.commit_with(CommitOptions::new().timestamp(400));
    let c_end = doc_c.oplog_vv().get(&33).copied().unwrap_or(0);

    let segments = vec![
        seg("11", 0, a1, "alice"),
        seg("22", 0, b_end, "bob"),
        seg("33", 0, c_end, "carol"),
    ];
    Ok((doc_c, segments))
}

#[test]
fn oplog_field_history_and_row_recreate_container_id_isolation() -> TestResult {
    let (doc_c, segments) = build_row_recreate_fixture()?;

    // Live blame for recreated row-1 MUST credit Carol (not stale Alice/Bob container).
    let report = compute_document_blame_report(&doc_c, &segments, None)?;
    assert_eq!(report.row_blame.len(), 1);
    assert_eq!(
        report.row_blame[0]
            .created_by
            .as_ref()
            .map(|w| w.writer_user_id.as_str()),
        Some("carol")
    );
    assert_eq!(
        report.row_blame[0]
            .field_blame
            .iter()
            .find(|f| f.field_key == "email")
            .and_then(|f| f.writer_user_id.as_deref()),
        Some("carol")
    );

    // Field history records Ada -> Grace -> deleted in chronological order.
    let fh = inspect_field_history(&doc_c, &segments, "firstName")?;
    assert_eq!(fh.len(), 3);
    assert_eq!(fh[0].value.as_deref(), Some("Ada"));
    assert_eq!(
        fh[0].writer.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("alice")
    );
    assert_eq!(fh[1].value.as_deref(), Some("Grace"));
    assert_eq!(
        fh[1].writer.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("bob")
    );
    assert!(fh[2].deleted);
    assert_eq!(
        fh[2].writer.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("bob")
    );

    // Row history records create (alice) -> update (bob) -> delete (bob) -> recreate (carol).
    let rh = inspect_row_history(&doc_c, &segments, "row-1")?;
    let actions: Vec<&str> = rh.iter().map(|e| e.action.as_str()).collect();
    assert_eq!(actions, vec!["created", "updated", "deleted", "created"]);
    assert_eq!(
        rh[0].writer.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("alice")
    );
    assert_eq!(
        rh[2].writer.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("bob")
    );
    assert_eq!(
        rh[3].writer.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("carol")
    );

    // Deleted row tombstones recover the deleted row-1 with Bob's final cell value.
    let deleted_rows = inspect_deleted_rows(&doc_c, &segments)?;
    assert_eq!(deleted_rows.len(), 1);
    assert_eq!(deleted_rows[0].row_id, "row-1");
    assert_eq!(
        deleted_rows[0].fields.get("email").map(String::as_str),
        Some("grace@v2")
    );
    assert_eq!(
        deleted_rows[0]
            .created_by
            .as_ref()
            .map(|w| w.writer_user_id.as_str()),
        Some("alice")
    );
    assert_eq!(
        deleted_rows[0]
            .deleted_by
            .as_ref()
            .map(|w| w.writer_user_id.as_str()),
        Some("bob")
    );
    Ok(())
}

#[test]
fn concurrent_writes_of_a_field_come_in_order_of_time_and_then_of_peer() -> TestResult {
    let doc = create_document_with_peer_id(9)?;
    let other = create_document_with_peer_id(10)?;
    for (doc, values) in [
        (&doc, ["nine", "nine again"]),
        (&other, ["ten", "ten again"]),
    ] {
        for value in values {
            let title = ("title".to_owned(), Some(value.to_owned()));
            write_structured_fields(doc, &StringMap::from([title]))?;
        }
    }
    import_updates(&doc, &[export_all_updates(&other)?])?;

    let written: Vec<(u32, String)> = inspect_field_history(&doc, &[], "title")?
        .into_iter()
        .map(|entry| (entry.lamport, entry.value.unwrap_or_default()))
        .collect();
    // Peers are compared as text, so 10 comes before 9.
    let expected = [(0, "ten"), (0, "nine"), (1, "ten again"), (1, "nine again")];
    assert_eq!(
        written,
        expected.map(|(time, value)| (time, value.to_owned()))
    );
    Ok(())
}

#[test]
fn inspect_deleted_regions_recovers_forward_and_backspace_deletes_with_both_identities()
-> TestResult {
    let doc_a = create_document_with_peer_id(41)?;
    initialize_document_kind(&doc_a, "note")?;
    doc_a.get_text("text").insert(0, "Hello 👋 secret world!")?;
    doc_a.commit_with(CommitOptions::new().timestamp(1_000));
    let a_end = doc_a.oplog_vv().get(&41).copied().unwrap_or(0);
    let u_a = export_all_updates(&doc_a)?;

    let doc_b = create_document_with_peer_id(42)?;
    import_updates(&doc_b, &[u_a.as_slice()])?;
    // Forward delete "👋 secret " (index 6, len 9 chars)
    doc_b.get_text("text").delete(6, 9)?;
    doc_b.commit_with(CommitOptions::new().timestamp(2_000));
    // Simulate backward backspace deletes ("d", then "l") so Loro coalesces negative len.
    doc_b.get_text("text").delete(10, 1)?;
    doc_b.get_text("text").delete(9, 1)?;
    doc_b.commit_with(CommitOptions::new().timestamp(3_000));
    let b_end = doc_b.oplog_vv().get(&42).copied().unwrap_or(0);

    let segments = vec![seg("41", 0, a_end, "alice"), seg("42", 0, b_end, "bob")];
    let regions = inspect_deleted_regions(&doc_b, &segments)?;
    let full: Vec<(&str, Option<&str>, Option<&str>, i64)> = regions
        .iter()
        .map(|r| {
            (
                r.text.as_str(),
                r.author.as_ref().map(|w| w.writer_user_id.as_str()),
                r.deleter.as_ref().map(|w| w.writer_user_id.as_str()),
                r.deleter_committed_at,
            )
        })
        .collect();
    assert_eq!(
        full,
        vec![
            ("👋 secret ", Some("alice"), Some("bob"), 2_000),
            ("ld", Some("alice"), Some("bob"), 3_000),
        ]
    );

    // Split peer 42's forward delete [0, 9) across two signers and leave the
    // second backspace counter [10, 11) uncovered to prove counter-exact
    // deleter attribution (including reverse mapping for negative-len deletes).
    let split_segments = vec![
        seg("41", 0, a_end, "alice"),
        seg("42", 0, 2, "bob-1"),
        seg("42", 2, 9, "bob-2"),
        seg("42", 9, 10, "bob-3"),
    ];
    let split_regions = inspect_deleted_regions(&doc_b, &split_segments)?;
    let summary: Vec<(&str, Option<&str>, i32)> = split_regions
        .iter()
        .map(|r| {
            (
                r.text.as_str(),
                r.deleter.as_ref().map(|w| w.writer_user_id.as_str()),
                r.deleter_counter,
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            ("👋 ", Some("bob-1"), 0),
            ("secret ", Some("bob-2"), 2),
            ("d", Some("bob-3"), 9),
            ("l", None, 10),
        ]
    );
    Ok(())
}

#[test]
fn row_history_preserves_same_peer_merged_create_edit_delete_recreate() -> TestResult {
    // Create -> edit email (identical @updatedAt so Loro elides it) -> edit
    // email again -> edit disjoint cell -> delete -> recreate within one change.
    let doc = create_document_with_peer_id(55)?;
    initialize_document_kind(&doc, "contact")?;
    for (k, v, at) in [
        ("email", "v1@example.com", "2026-04-02T00:00:00.000Z"),
        ("email", "v2@example.com", "2026-04-02T00:00:00.000Z"),
        ("email", "v2b@example.com", "2026-04-02T00:00:00.010Z"),
        ("note", "memo", "2026-04-02T00:00:00.020Z"),
    ] {
        upsert_cell(&doc, "row-fast", k, v, "alice", at)?;
    }
    assert!(delete_document_row(&doc, "row-fast")?);
    upsert_cell(
        &doc,
        "row-fast",
        "email",
        "v3@example.com",
        "alice",
        "2026-04-02T00:00:00.030Z",
    )?;

    let end = doc.oplog_vv().get(&55).copied().unwrap_or(0);
    let schema = doc.export_json_updates_without_peer_compression(
        &loro::VersionVector::new(),
        &doc.state_vv(),
    )?;
    assert_eq!(schema.changes.len(), 1);
    let rh = inspect_row_history(&doc, &[seg("55", 0, end, "alice")], "row-fast")?;

    let actions: Vec<&str> = rh.iter().map(|e| e.action.as_str()).collect();
    assert_eq!(
        actions,
        vec![
            "created", "updated", "updated", "updated", "deleted", "created"
        ]
    );
    let vals: Vec<Option<&str>> = rh
        .iter()
        .map(|e| e.cell_changes.first().and_then(|c| c.value.as_deref()))
        .collect();
    assert_eq!(
        vals,
        vec![
            Some("v1@example.com"),
            Some("v2@example.com"),
            Some("v2b@example.com"),
            Some("memo"),
            None,
            Some("v3@example.com"),
        ]
    );
    Ok(())
}

#[test]
fn inspect_deleted_rows_preserves_both_deleters_on_concurrent_deletes() -> TestResult {
    let doc_a = create_document_with_peer_id(61)?;
    initialize_document_kind(&doc_a, "contact")?;
    upsert_cell(
        &doc_a,
        "row-shared",
        "email",
        "shared@example.com",
        "alice",
        "2026-04-02T00:00:00Z",
    )?;
    doc_a.commit_with(CommitOptions::new().timestamp(100));
    let a_end = doc_a.oplog_vv().get(&61).copied().unwrap_or(0);
    let u_a = export_all_updates(&doc_a)?;

    let fork_delete = |peer: u64, ts: i64| -> TestResult<(i32, Vec<u8>)> {
        let fork = create_document_with_peer_id(peer)?;
        import_updates(&fork, &[u_a.as_slice()])?;
        assert!(delete_document_row(&fork, "row-shared")?);
        fork.commit_with(CommitOptions::new().timestamp(ts));
        let end = fork.oplog_vv().get(&peer).copied().unwrap_or(0);
        Ok((end, export_all_updates(&fork)?))
    };
    let (b_end, u_b) = fork_delete(62, 200)?;
    let (c_end, u_c) = fork_delete(63, 210)?;

    import_updates(&doc_a, &[u_b.as_slice(), u_c.as_slice()])?;
    let segments = vec![
        seg("61", 0, a_end, "alice"),
        seg("62", 0, b_end, "bob"),
        seg("63", 0, c_end, "carol"),
    ];
    let deleted = inspect_deleted_rows(&doc_a, &segments)?;
    assert_eq!(deleted.len(), 2);
    let deleters: Vec<Option<&str>> = deleted
        .iter()
        .map(|d| d.deleted_by.as_ref().map(|w| w.writer_user_id.as_str()))
        .collect();
    assert_eq!(deleters, vec![Some("bob"), Some("carol")]);
    for tombstone in &deleted {
        assert_eq!(tombstone.row_id, "row-shared");
        assert_eq!(
            tombstone.fields.get("email").map(String::as_str),
            Some("shared@example.com")
        );
        assert_eq!(
            tombstone
                .created_by
                .as_ref()
                .map(|w| w.writer_user_id.as_str()),
            Some("alice")
        );
    }
    Ok(())
}
