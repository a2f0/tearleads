//! Unit tests for [`super::reduce_verified_attribution_spans`] and
//! [`super::overlay_local_uncommitted_spans`].

use super::*;
use crate::repos::document_attribution::overlay_local_uncommitted_spans;
use AttributionAuthorityKind::{Direct, LocalUncommitted};

fn direct_update(
    update_id: &str,
    writer: &str,
    device: &str,
    spans: Vec<(&str, i32, i32)>,
) -> IncomingAttributionUpdate {
    IncomingAttributionUpdate {
        update_id: update_id.to_owned(),
        writer_user_id: writer.to_owned(),
        writer_device_id: device.to_owned(),
        writer_key_fingerprint: format!("fp-{writer}-{device}"),
        authority_kind: AttributionAuthorityKind::Direct,
        signed_at: "2026-04-10T00:00:00.000Z".to_owned(),
        server_created_at: "2026-04-10T00:00:01.000Z".to_owned(),
        transparency: TransparencyProofCoords::default(),
        spans: spans
            .into_iter()
            .map(|(p, s, e)| IncomingAttributionSpan::plain(p.to_owned(), s, e))
            .collect(),
    }
}

/// Changes of this device that the server has not confirmed. Nobody is named if `writer` is empty.
fn local_update(
    update_id: &str,
    writer: &str,
    spans: Vec<(&str, i32, i32)>,
) -> IncomingAttributionUpdate {
    let named = |text: &str| if writer.is_empty() { "" } else { text }.to_owned();
    IncomingAttributionUpdate {
        writer_device_id: named("dev-local"),
        writer_key_fingerprint: named("fp-local"),
        authority_kind: AttributionAuthorityKind::LocalUncommitted,
        signed_at: String::new(),
        server_created_at: String::new(),
        ..direct_update(update_id, writer, "", spans)
    }
}

fn alice() -> LocalUncommittedAuthor {
    LocalUncommittedAuthor {
        writer_user_id: "alice".to_owned(),
        writer_device_id: "dev-a".to_owned(),
        writer_key_fingerprint: "fp-a".to_owned(),
    }
}

fn coords(log_id: &str, tree_size: i64, leaf_index: i64) -> TransparencyProofCoords {
    TransparencyProofCoords {
        log_id: Some(log_id.to_owned()),
        tree_size: Some(tree_size),
        leaf_index: Some(leaf_index),
    }
}

/// The peer and the counters of each span, and what vouches for it.
fn extents(rows: &[VerifiedAttributionSpan]) -> Vec<(&str, i32, i32, AttributionAuthorityKind)> {
    rows.iter()
        .map(|row| {
            (
                row.peer_id.as_str(),
                row.start_counter,
                row.end_counter,
                row.authority_kind,
            )
        })
        .collect()
}

/// The update that each span is credited to, and its place in the order of receipt.
fn credits(rows: &[VerifiedAttributionSpan]) -> Vec<(&str, i64)> {
    rows.iter()
        .map(|row| (row.update_id.as_str(), row.receive_order))
        .collect()
}

#[test]
fn earliest_accepted_verified_span_wins_and_later_overlap_gets_only_gaps() {
    let u1 = direct_update("u1", "bob", "dev-b", vec![("10", 0, 5), ("2", 0, 3)]);
    let u2 = direct_update("u2", "alice", "dev-a", vec![("10", 0, 8), ("10", 10, 12)]);
    let plan = reduce_verified_attribution_spans(&[], &[u1.clone(), u2.clone()]);
    assert_eq!(plan.delete_keys, Vec::<(String, i32)>::new());
    let state = apply_reduction_plan_in_memory(&[], &plan);
    assert_eq!(
        extents(&state),
        [
            ("2", 0, 3, Direct),
            ("10", 0, 5, Direct),
            ("10", 5, 8, Direct),
            ("10", 10, 12, Direct)
        ]
    );
    assert_eq!(
        credits(&state),
        [("u1", 1), ("u1", 1), ("u2", 2), ("u2", 2)]
    );

    // Idempotent re-application produces an empty plan.
    let replay = reduce_verified_attribution_spans(&state, &[u1, u2]);
    assert!(replay.is_empty());

    // Later fill-in of interior gap [8, 10) gets receive_order 3 without touching u1 or u2.
    let u3 = direct_update("u3", "carol", "dev-c", vec![("10", 0, 12)]);
    let gap_plan = reduce_verified_attribution_spans(&state, &[u3]);
    assert_eq!(gap_plan.delete_keys, Vec::<(String, i32)>::new());
    assert_eq!(extents(&gap_plan.insert_rows), [("10", 8, 10, Direct)]);
    assert_eq!(credits(&gap_plan.insert_rows), [("u3", 3)]);
}

#[test]
fn verified_span_upgrades_splits_and_replaces_local_uncommitted_spans() {
    let local = local_update("local-1", "alice", vec![("42", 0, 10)]);
    let p0 = reduce_verified_attribution_spans(&[], &[local]);
    let s0 = apply_reduction_plan_in_memory(&[], &p0);
    assert_eq!(extents(&s0), [("42", 0, 10, LocalUncommitted)]);
    assert_eq!(credits(&s0), [("local-1", 0)]);

    // Verified middle slice [3, 7) splits uncommitted into [0, 3) and [7, 10).
    let mid = direct_update("u-mid", "alice", "dev-a", vec![("42", 3, 7)]);
    let p1 = reduce_verified_attribution_spans(&s0, &[mid]);
    assert_eq!(p1.delete_keys, vec![("42".to_owned(), 0)]);
    let s1 = apply_reduction_plan_in_memory(&s0, &p1);
    assert_eq!(
        extents(&s1),
        [
            ("42", 0, 3, LocalUncommitted),
            ("42", 3, 7, Direct),
            ("42", 7, 10, LocalUncommitted)
        ]
    );
    assert_eq!(credits(&s1), [("local-1", 0), ("u-mid", 1), ("local-1", 0)]);

    // Verified push-ack covering [0, 10) upgrades remaining gaps [0, 3) and [7, 10),
    // never overwriting earlier verified [3, 7).
    let full = direct_update("u-full", "alice", "dev-a", vec![("42", 0, 10)]);
    let p2 = reduce_verified_attribution_spans(&s1, &[full]);
    assert_eq!(
        p2.delete_keys,
        vec![("42".to_owned(), 0), ("42".to_owned(), 7)]
    );
    let s2 = apply_reduction_plan_in_memory(&s1, &p2);
    assert_eq!(
        extents(&s2),
        [
            ("42", 0, 3, Direct),
            ("42", 3, 7, Direct),
            ("42", 7, 10, Direct)
        ]
    );
    assert_eq!(credits(&s2), [("u-full", 2), ("u-mid", 1), ("u-full", 2)]);

    // A subsequent local_uncommitted attempt over [0, 12) only fills [10, 12).
    let later_local = local_update("local-2", "alice", vec![("42", 0, 12)]);
    let p3 = reduce_verified_attribution_spans(&s2, &[later_local]);
    let s3 = apply_reduction_plan_in_memory(&s2, &p3);
    assert_eq!(s3.len(), 4);
    assert_eq!(extents(&s3[3..]), [("42", 10, 12, LocalUncommitted)]);
}

#[test]
fn overlay_local_uncommitted_synthesizes_gaps_and_hydrates_blank_author() {
    let verified = direct_update("u1", "alice", "dev-a", vec![("7", 0, 4)]);
    let blank_local = local_update("q-1", "", vec![("7", 4, 6)]);
    let plan = reduce_verified_attribution_spans(&[], &[verified, blank_local]);
    let persisted = apply_reduction_plan_in_memory(&[], &plan);

    let effective = overlay_local_uncommitted_spans(
        &persisted,
        &[],
        &[("7".to_owned(), 9), ("99".to_owned(), 2)],
        &alice(),
    );
    assert_eq!(
        extents(&effective),
        [
            ("7", 0, 4, Direct),
            ("7", 4, 6, LocalUncommitted),
            ("7", 6, 9, LocalUncommitted),
            ("99", 0, 2, LocalUncommitted)
        ]
    );
    assert!(effective.iter().all(|row| row.writer_user_id == "alice"));
}

#[test]
fn baseline_blocks_pre_ledger_overlap_and_backfills_blank_server_created_at() {
    let baseline = vec![IncomingAttributionSpan::plain("10".to_owned(), 0, 5)];
    let overlapping = direct_update("u-later", "mallory", "dev-m", vec![("10", 0, 8)]);
    let plan = reduce_verified_attribution_spans_with_baseline(&[], &baseline, &[overlapping]);
    let rows = apply_reduction_plan_in_memory(&[], &plan);
    assert_eq!(extents(&rows), [("10", 5, 8, Direct)]);
    assert_eq!(credits(&rows), [("u-later", 1)]);

    // Already-committed counters in `baseline` are NOT labeled `local_uncommitted`.
    let view =
        overlay_local_uncommitted_spans(&rows, &baseline, &[("10".to_owned(), 10)], &alice());
    assert_eq!(
        extents(&view),
        [("10", 5, 8, Direct), ("10", 8, 10, LocalUncommitted)]
    );

    // Blank `server_created_at` on a verified push-ack row is backfilled once the
    // exact same update_id is observed with a server timestamp.
    let mut no_ts = direct_update("u-push", "alice", "dev-a", vec![("20", 0, 4)]);
    no_ts.server_created_at = String::new();
    let p0 = reduce_verified_attribution_spans(&[], &[no_ts]);
    let s0 = apply_reduction_plan_in_memory(&[], &p0);
    assert_eq!(s0[0].server_created_at, "");

    let with_ts = direct_update("u-push", "alice", "dev-a", vec![("20", 0, 4)]);
    let p1 = reduce_verified_attribution_spans(&s0, &[with_ts]);
    assert_eq!(
        p1.backfill_server_created_at,
        vec![("20".to_owned(), 0, "2026-04-10T00:00:01.000Z".to_owned())]
    );
    let s1 = apply_reduction_plan_in_memory(&s0, &p1);
    assert_eq!(s1[0].server_created_at, "2026-04-10T00:00:01.000Z");

    // NULL transparency coordinates on an existing verified row are backfilled
    // once the same update_id is observed with verified proof coords, without
    // overwriting already-populated coords or changing ownership.
    let mut with_coords = direct_update("u-push", "alice", "dev-a", vec![("20", 0, 4)]);
    with_coords.transparency = coords("transparency.tearleads.com/v1/local", 42, 17);
    let p2 = reduce_verified_attribution_spans(&s1, &[with_coords.clone()]);
    assert_eq!(
        p2.backfill_transparency,
        vec![("20".to_owned(), 0, with_coords.transparency.clone())]
    );
    let s2 = apply_reduction_plan_in_memory(&s1, &p2);
    assert_eq!(s2[0].transparency, with_coords.transparency);

    // Once populated, a later conflicting cross-log or lower-index coord update must NOT overwrite.
    let mut other_coords = direct_update("u-push", "mallory", "dev-m", vec![("20", 0, 4)]);
    other_coords.transparency = coords("other-log", 99, 98);
    let p3 = reduce_verified_attribution_spans(&s2, &[other_coords]);
    assert!(p3.is_empty());

    // Same-log earlier leaf_index (e.g., DEK fallback) must NOT downgrade an existing content_head.
    let mut downgrade_coords = direct_update("u-push", "alice", "dev-a", vec![("20", 0, 4)]);
    downgrade_coords.transparency = coords("transparency.tearleads.com/v1/local", 42, 9);
    assert!(reduce_verified_attribution_spans(&s2, &[downgrade_coords]).is_empty());

    // Same-log higher leaf_index (e.g., DEK leaf -> document_content_head leaf) DOES upgrade.
    let mut upgrade_coords = direct_update("u-push", "alice", "dev-a", vec![("20", 0, 4)]);
    upgrade_coords.transparency = coords("transparency.tearleads.com/v1/local", 50, 25);
    let p4 = reduce_verified_attribution_spans(&s2, &[upgrade_coords.clone()]);
    assert_eq!(
        p4.backfill_transparency,
        vec![("20".to_owned(), 0, upgrade_coords.transparency.clone())]
    );
    let s4 = apply_reduction_plan_in_memory(&s2, &p4);
    assert_eq!(s4[0].transparency, upgrade_coords.transparency);
}

#[test]
fn authored_and_relayed_spans_in_one_update_preserve_author_and_relayer() {
    let update = IncomingAttributionUpdate {
        update_id: "u-mixed".to_owned(),
        writer_user_id: "alice".to_owned(),
        writer_device_id: "dev-alice".to_owned(),
        writer_key_fingerprint: "fp-alice".to_owned(),
        authority_kind: AttributionAuthorityKind::Direct,
        signed_at: "2026-04-10T00:00:00.000Z".to_owned(),
        server_created_at: "2026-04-10T00:00:01.000Z".to_owned(),
        transparency: TransparencyProofCoords::default(),
        spans: vec![
            IncomingAttributionSpan {
                peer_id: "10".to_owned(),
                start_counter: 0,
                end_counter: 3,
                peer_author: Some(VerifiedPeerAuthor {
                    author_user_id: "bob".to_owned(),
                    author_device_id: "dev-bob".to_owned(),
                    author_key_fingerprint: "fp-bob".to_owned(),
                    authority_kind: AttributionAuthorityKind::Relayed,
                }),
            },
            IncomingAttributionSpan {
                peer_id: "20".to_owned(),
                start_counter: 0,
                end_counter: 2,
                peer_author: Some(VerifiedPeerAuthor {
                    author_user_id: "alice".to_owned(),
                    author_device_id: "dev-alice".to_owned(),
                    author_key_fingerprint: "fp-alice".to_owned(),
                    authority_kind: AttributionAuthorityKind::Authored,
                }),
            },
            IncomingAttributionSpan::plain("30".to_owned(), 0, 1),
        ],
    };
    let plan = reduce_verified_attribution_spans(&[], &[update]);
    let rows = apply_reduction_plan_in_memory(&[], &plan);
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].authority_kind, AttributionAuthorityKind::Relayed);
    assert_eq!(rows[0].writer_user_id, "alice");
    assert_eq!(rows[0].author_user_id, "bob");
    assert_eq!(rows[0].receive_order, 1);

    assert_eq!(rows[1].authority_kind, AttributionAuthorityKind::Authored);
    assert_eq!(rows[1].writer_user_id, "alice");
    assert_eq!(rows[1].author_user_id, "alice");
    assert_eq!(rows[1].receive_order, 1);

    assert_eq!(rows[2].authority_kind, AttributionAuthorityKind::Direct);
    assert_eq!(rows[2].writer_user_id, "alice");
    assert_eq!(rows[2].author_user_id, "");
    assert_eq!(rows[2].receive_order, 1);
}
