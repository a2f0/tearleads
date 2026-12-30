//! Unit tests for three-way text merging and row merging in
//! [`super::step_doc_seed_merge`].

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_core::canonical::StringMap;

use crate::crdt::create_document_with_peer_id;
use crate::crdt::document_shape::{
    DocumentRowAttribution, list_document_rows, replace_document_row, upsert_document_row,
};

use super::merge_rows_by_id_three_way;
use super::text_merge::merge_three_way_text;

#[test]
fn merge_three_way_text_covers_disjoint_conflicts_shared_inserts_newlines_and_oversized() {
    let cases = [
        ("local unchanged", "a\nb", "a1\nb", "a\nb", "a1\nb"),
        ("remote unchanged", "a\nb", "a\nb", "a\nb2", "a\nb2"),
        ("identical edits", "a\nb", "x\ny", "x\ny", "x\ny"),
        (
            "disjoint lines",
            "1\n2\n3",
            "1A\n2\n3",
            "1\n2\n3B",
            "1A\n2\n3B",
        ),
        ("same-region conflict", "1\n2", "1\nR", "1\nL", "1\nR\nL"),
        ("shared prefix insert", "1", "1\nX", "1\nX\nY", "1\nX\nY"),
        ("shared prefix reverse", "1", "1\nX\nY", "1\nX", "1\nX\nY"),
        (
            "shared suffix insert",
            "1",
            "1\nA\nZ",
            "1\nB\nZ",
            "1\nA\nB\nZ",
        ),
        ("empty base both edit", "", "R", "L", "R\nL"),
        ("empty local clears", "a\nb", "a\nb", "", ""),
        ("empty remote clears", "a\nb", "", "a\nb", ""),
        (
            "trailing newline kept",
            "a\nb\n",
            "aA\nb\n",
            "a\nbB\n",
            "aA\nbB\n",
        ),
        ("adjacent line deletes", "A\nB\nC", "B\nC", "A\nC", "C"),
        (
            "both insert before unchanged base line",
            "1\n2\n3",
            "R\n1\n2\n3",
            "L\n1\nM\n2\n3",
            "R\nL\n1\nM\n2\n3",
        ),
        (
            "remote inserts before local edit",
            "1\n2",
            "R\n1\n2",
            "1L\n2",
            "R\n1L\n2",
        ),
        (
            "remote inserts before local delete",
            "1\n2",
            "R\n1\n2",
            "2",
            "R\n2",
        ),
        (
            "local inserts before remote edit",
            "1\n2",
            "1R\n2",
            "L\n1\n2",
            "L\n1R\n2",
        ),
        (
            "local inserts before remote delete",
            "1\n2",
            "2",
            "L\n1\n2",
            "L\n2",
        ),
        (
            "shared insert before local edit",
            "1\n2",
            "X\n1\n2",
            "X\n1L\n2",
            "X\n1L\n2",
        ),
        (
            "remote inserts anchor line before local delete",
            "1\n2",
            "2\n1\n2",
            "2",
            "2\n2",
        ),
        (
            "local inserts anchor line before remote delete",
            "1\n2",
            "2",
            "2\n1\n2",
            "2\n2",
        ),
    ];
    for (name, base, remote, local, expected) in cases {
        assert_eq!(
            merge_three_way_text(base, remote, local),
            expected,
            "{name}"
        );
    }
}

#[test]
fn merge_three_way_text_scales_linearly_for_oversized_notes() {
    // Oversized note (> 500x500 > MAX_LCS_CELLS) with repeated blank lines next
    // to a remote edit, a remote delete, and a local edit.
    let base_lines: Vec<String> = (0..600)
        .map(|i| {
            if i % 5 == 2 {
                String::new()
            } else {
                format!("line-{i:04}")
            }
        })
        .collect();
    let base = base_lines.join("\n");
    let mut remote_lines = base_lines.clone();
    if let Some(first) = remote_lines.first_mut() {
        *first = "line-0000-remote".to_owned();
    }
    if let Some(slot) = remote_lines.get_mut(13) {
        *slot = "line-0013-remote-edit".to_owned();
    }
    // Delete line 23 (adjacent to blank line 22).
    remote_lines.remove(23);

    let mut local_lines = base_lines;
    if let Some(last) = local_lines.last_mut() {
        *last = "line-0599-local".to_owned();
    }
    let merged = merge_three_way_text(&base, &remote_lines.join("\n"), &local_lines.join("\n"));
    let merged_lines: Vec<&str> = merged.split('\n').collect();
    assert_eq!(
        merged_lines.len(),
        599,
        "oversized merge must keep delete and avoid duplicating body"
    );
    assert_eq!(merged_lines.first().copied(), Some("line-0000-remote"));
    assert_eq!(merged_lines.get(13).copied(), Some("line-0013-remote-edit"));
    assert!(!merged_lines.contains(&"line-0013"));
    assert!(!merged_lines.contains(&"line-0023"));
    assert_eq!(merged_lines.last().copied(), Some("line-0599-local"));
    assert_eq!(merged_lines.get(299).copied(), Some("line-0300"));
}

#[test]
fn merge_rows_by_id_clears_removed_fields_and_merges_shared_non_seed_rows() {
    let attr = DocumentRowAttribution {
        user_id: "u1".to_owned(),
        at: "2026-04-07T00:00:00Z".to_owned(),
    };
    let seed = create_document_with_peer_id(10).unwrap();
    let target = create_document_with_peer_id(20).unwrap();
    let local = create_document_with_peer_id(30).unwrap();

    let base_fields = StringMap::from_pairs([
        ("text".to_owned(), "Seed".to_owned()),
        ("dueDate".to_owned(), "2026-04-10".to_owned()),
    ]);
    upsert_document_row(&seed, "r1", &base_fields, &attr).unwrap();
    upsert_document_row(&target, "r1", &base_fields, &attr).unwrap();
    upsert_document_row(&local, "r1", &base_fields, &attr).unwrap();

    // Target edits `text`; local clears `dueDate` (replaceAllFields).
    let target_r1 = StringMap::from_pairs([
        ("text".to_owned(), "Seed (A)".to_owned()),
        ("dueDate".to_owned(), "2026-04-10".to_owned()),
    ]);
    replace_document_row(&target, "r1", &target_r1, &attr).unwrap();
    let local_r1 = StringMap::from_pairs([("text".to_owned(), "Seed".to_owned())]);
    replace_document_row(&local, "r1", &local_r1, &attr).unwrap();

    // Both target and local added the same deterministic non-seed row `r2`, and local edited it.
    let target_r2 = StringMap::from_pairs([
        ("text".to_owned(), "Added".to_owned()),
        ("priority".to_owned(), "low".to_owned()),
    ]);
    let local_r2 = StringMap::from_pairs([
        ("text".to_owned(), "Added (B)".to_owned()),
        ("priority".to_owned(), "high".to_owned()),
    ]);
    upsert_document_row(&target, "r2", &target_r2, &attr).unwrap();
    upsert_document_row(&local, "r2", &local_r2, &attr).unwrap();

    merge_rows_by_id_three_way(&target, &seed, &local).unwrap();
    let rows = list_document_rows(&target);
    let r1 = rows.iter().find(|r| r.id == "r1").unwrap();
    assert_eq!(r1.fields.get("text").map(String::as_str), Some("Seed (A)"));
    assert_eq!(
        r1.fields.get("dueDate"),
        None,
        "offline cleared row field must be deleted on target"
    );
    let r2 = rows.iter().find(|r| r.id == "r2").unwrap();
    assert_eq!(r2.fields.get("text").map(String::as_str), Some("Added (B)"));
    assert_eq!(r2.fields.get("priority").map(String::as_str), Some("high"));
}

#[test]
fn build_owner_merge_plan_orders_tail_causally_when_clock_moves_backwards() {
    use tearleads_client::repos::history::{
        DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    };

    use crate::crdt::document_shape::{
        RawFieldValue, read_raw_structured_fields, write_structured_fields,
    };
    use crate::crdt::{
        encode_base64, encode_version_vector, export_updates_since, get_import_blob_metadata,
        import_updates,
    };

    use super::owner::{build_owner_merge_plan, replay_owner_merge_plan};

    // Peer 77 writes the local edit (`b1`); a DIFFERENT peer 99 (mirroring
    // `commands_seed`'s fresh random `runtime_peer_seed`) imports `b1` and
    // writes `seed-owner:` (`b2`) whose cross-peer dependency lives in
    // `dependency_version_vector`, NOT `partial_start_version_vector`.
    let doc1 = create_document_with_peer_id(77).unwrap();
    write_structured_fields(
        &doc1,
        &StringMap::from_pairs([
            ("firstName".to_owned(), Some("Alex".to_owned())),
            ("isSelf".to_owned(), Some("1".to_owned())),
        ]),
    )
    .unwrap();
    doc1.commit();
    let vv1 = encode_version_vector(&doc1);
    let b1 = export_updates_since(&doc1, None).unwrap();
    let m1 = get_import_blob_metadata(&b1).unwrap();

    let doc2 = create_document_with_peer_id(99).unwrap();
    import_updates(&doc2, &[zeroize::Zeroizing::new(b1.clone())]).unwrap();
    write_structured_fields(
        &doc2,
        &StringMap::from_pairs([("lastName".to_owned(), Some("Reyes".to_owned()))]),
    )
    .unwrap();
    doc2.commit();
    let b2 = export_updates_since(&doc2, Some(&vv1)).unwrap();
    let m2 = get_import_blob_metadata(&b2).unwrap();

    let mk = |id: &str, uid: &str, bytes: &[u8], start: String, end: String, ts: &str| {
        DocumentHistoryUpdate {
            id: id.to_owned(),
            app_kind: "documents".to_owned(),
            local_id: "self".to_owned(),
            update_data: encode_base64(bytes),
            created_at: ts.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: uid.to_owned(),
                partial: Some(PartialVersionRange {
                    start_version_vector: start,
                    end_version_vector: end,
                }),
                rekey_count: 0,
            },
        }
    };
    // Simulate clock moving backwards: cross-peer dependent `seed-owner:` has
    // earlier `created_at` and appears BEFORE its causal parent `local:`.
    let reversed_tail = vec![
        mk(
            "seed-owner:u2",
            "u2",
            &b2,
            m2.partial_start_version_vector,
            m2.partial_end_version_vector,
            "2026-04-07T09:59:00Z",
        ),
        mk(
            "local:u1",
            "u1",
            &b1,
            m1.partial_start_version_vector,
            m1.partial_end_version_vector,
            "2026-04-07T10:00:00Z",
        ),
    ];
    let plan = build_owner_merge_plan(None, &reversed_tail)
        .expect("cross-peer causal ordering must avoid UnresolvedDependencies")
        .expect("plan");
    let target = create_document_with_peer_id(88).unwrap();
    write_structured_fields(
        &target,
        &StringMap::from_pairs([
            ("firstName".to_owned(), Some("Maya".to_owned())),
            ("lastName".to_owned(), Some("Reyes".to_owned())),
        ]),
    )
    .unwrap();
    target.commit();
    replay_owner_merge_plan(&target, &plan).unwrap();
    assert_eq!(
        read_raw_structured_fields(&target).get("firstName"),
        Some(&RawFieldValue::String("Alex".to_owned()))
    );
}
