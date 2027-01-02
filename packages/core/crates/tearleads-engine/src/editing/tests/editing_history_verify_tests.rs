use loro::ExportMode;

use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_version_vector_counters, export_full_history_snapshot,
    import_snapshot, import_updates,
};
use crate::editing::{
    CreditedHistoryUpdate, DocumentHistoryViewer, compare_local_and_signed_docs,
    credit_document_history_updates_with_claims,
};

#[test]
fn credit_history_updates_handles_overlaps_gaps_and_numeric_peer_ordering()
-> Result<(), Box<dyn std::error::Error>> {
    let mk = |id: &str,
              start: &[(&str, i32)],
              end: &[(&str, i32)]|
     -> Result<CreditedHistoryUpdate, Box<dyn std::error::Error>> {
        let s_map: tearleads_core::canonical::StringMap<i32> =
            start.iter().map(|&(k, v)| (k.to_owned(), v)).collect();
        let e_map: tearleads_core::canonical::StringMap<i32> =
            end.iter().map(|&(k, v)| (k.to_owned(), v)).collect();
        Ok(CreditedHistoryUpdate {
            created_at: format!("2026-11-25T00:00:0{}.000Z", id.len()),
            partial_end_version_vector: encode_version_vector_counters(&e_map)?,
            partial_start_version_vector: encode_version_vector_counters(&s_map)?,
            signed_at: "2026-11-25T00:00:00.000Z".to_owned(),
            update_id: id.to_owned(),
            writer_device_id: format!("{id}-dev"),
            writer_key_fingerprint: format!("{id}-key"),
            writer_user_id: format!("{id}-user"),
        })
    };

    assert_eq!(
        credit_document_history_updates_with_claims(&[], None)?.len(),
        0
    );
    assert_eq!(
        credit_document_history_updates_with_claims(
            &[mk("noop", &[("99", 5)], &[("99", 5)])?],
            None
        )?
        .len(),
        0
    );

    // Overlapping relay + gap filling + zero-width span + numeric peer order ("11" before "222").
    let ranges = credit_document_history_updates_with_claims(
        &[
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
        ],
        None,
    )?;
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
    Ok(())
}

#[test]
fn detached_snapshot_and_canonical_history_comparison() -> Result<(), Box<dyn std::error::Error>> {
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

    // Multi-commit incremental replay vs compacted snapshot must match identically
    // even when Loro splits or merges adjacent same-peer changes/runs across exports.
    let authored = create_document_with_peer_id(88)?;
    initialize_document_kind(&authored, "note")?;
    set_document_text(&authored, "First draft")?;
    authored.commit();
    let vv1 = authored.oplog_vv();
    let update1 = authored.export(ExportMode::all_updates())?;

    set_document_text(&authored, "First draft revised")?;
    authored.commit();
    let update2 = authored.export(ExportMode::updates(&vv1))?;

    let local_snap = export_full_history_snapshot(&authored)?;
    let local_reconstructed = create_document_with_peer_id(1)?;
    import_snapshot(&local_reconstructed, &local_snap)?;

    let signed_replayed = create_document_with_peer_id(1)?;
    import_updates(&signed_replayed, &[update1.as_slice(), update2.as_slice()])?;

    let comparison = compare_local_and_signed_docs(&local_reconstructed, &signed_replayed);
    assert!(
        comparison.matches,
        "honest multi-update replay must match compacted local snapshot"
    );
    assert!(!comparison.server_ahead);

    // A forged document with a different op at the same peer/counter must still fail.
    let forged = create_document_with_peer_id(88)?;
    initialize_document_kind(&forged, "note")?;
    set_document_text(&forged, "Tampered draft")?;
    forged.commit();
    let forged_cmp = compare_local_and_signed_docs(&local_reconstructed, &forged);
    assert!(!forged_cmp.matches);
    Ok(())
}
