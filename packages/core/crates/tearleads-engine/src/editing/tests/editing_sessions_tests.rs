use tearleads_client::ports::{PortError, RngPort};
use tearleads_client::repos::containers::upsert_container;
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::search::search_documents_hybrid;
use tearleads_core::canonical::StringMap;

use super::session_fixture::{EditingDevice, TestResult, file, note_in, set_field};
use crate::crdt::document_shape::DocumentRowAttribution;
use crate::editing::{
    DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager,
    OpenDocumentSessionOptions, TextSpliceEncoding,
};
use crate::projectors::ALL_REGISTERED_DOCUMENT_KINDS;
use crate::test_support::{TempTestDir, local_folder, open_chacha_db};

struct SeqRng(u64);

impl RngPort for SeqRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for chunk in dest.chunks_mut(8) {
            self.0 = self.0.wrapping_add(1);
            let bytes = self.0.to_le_bytes();
            for (dst, src) in chunk.iter_mut().zip(bytes.iter()) {
                *dst = *src;
            }
        }
        Ok(())
    }
}

#[test]
fn interactive_sessions_cover_all_26_registered_document_kinds() -> TestResult {
    let dir = TempTestDir::new("editing-all-26");
    let mut conn = open_chacha_db(&dir, "all26.db", 0x11);
    let mut rng = SeqRng(1);
    upsert_container(&mut conn, &local_folder("c-root"))?;

    let mut mgr = DocumentSessionManager::new();
    assert_eq!(ALL_REGISTERED_DOCUMENT_KINDS.len(), 26);

    for (idx, &kind) in ALL_REGISTERED_DOCUMENT_KINDS.iter().enumerate() {
        let local_id = format!("doc-{kind}-{idx}");
        let mut opts = OpenDocumentSessionOptions::new(
            local_id.clone(),
            1000 + u64::try_from(idx).unwrap_or(0),
            "2026-04-01T00:00:00Z",
        );
        opts.document_kind = kind.to_owned();
        opts.container_id = Some("c-root".to_owned());
        opts.organization_id = Some("org-1".to_owned());

        let opened = mgr.open_session(&mut conn, &mut rng, &opts)?;
        assert_eq!(opened.document_kind, kind);
        assert!(opened.can_write());
        assert!(mgr.is_open(&local_id));

        let edit = DocumentSessionEdit::Batch(vec![
            DocumentSessionEdit::SetText {
                text: format!("Alpha {kind} body content"),
            },
            DocumentSessionEdit::PatchFields {
                patch: StringMap::from([
                    ("title".to_owned(), Some(format!("Title {kind}"))),
                    ("name".to_owned(), Some(format!("Name {kind}"))),
                    ("firstName".to_owned(), Some("Ada".to_owned())),
                    ("lastName".to_owned(), Some(format!("Lovelace {idx}"))),
                ]),
            },
            DocumentSessionEdit::SetIcon {
                icon: Some("lucide:file-text".to_owned()),
            },
        ]);
        let snap = mgr.apply_edit(
            &mut conn,
            &mut rng,
            &local_id,
            &edit,
            DocumentSessionCommitMode::Immediate,
            "2026-04-01T00:01:00Z",
        )?;
        assert_eq!(snap.document_kind, kind);
        assert_eq!(snap.icon.as_deref(), Some("lucide:file-text"));
        assert!(!snap.unsaved_local_edits);
        assert!(snap.has_pending_local_writes);

        let proj = get_document_projection(&mut conn, &local_id)?;
        let proj = proj.ok_or("missing document_projection row")?;
        assert_eq!(proj.document_kind, kind);
        assert_eq!(proj.title, snap.title);
        assert_eq!(proj.icon.as_deref(), Some("lucide:file-text"));

        assert!(mgr.flush_session_search_index(&mut conn, &local_id)?);
        assert!(mgr.close_session(&local_id));
    }

    let search_hits = search_documents_hybrid(&mut conn, "Alpha", 50)?;
    assert!(search_hits.iter().any(|id| id == "doc-note-0"));
    // Hidden system kind must not leak into search results.
    assert!(
        !search_hits
            .iter()
            .any(|id| id.contains("organization_profile"))
    );
    Ok(())
}

#[test]
fn incremental_text_splices_stage_coalescing_and_validation_issues() -> TestResult {
    let mut dev = EditingDevice::new("editing-splice-coalesce", 7, &["c-1"])?;
    let mut opts = note_in("c-1", "doc-card", 42, "Hello 👋 world");
    opts.document_kind = "credit_card".to_owned();
    let created = dev.open(&opts)?;
    assert_eq!(created.text, "Hello 👋 world");

    // Stage multiple keystroke edits in memory without hitting SQLite.
    let s1 = dev.stage(
        "doc-card",
        &DocumentSessionEdit::SpliceText {
            pos: 8, // UTF-16: "Hello " (6) + "👋" (2) = 8
            delete_len: 6,
            insert: " Rust!".to_owned(),
            encoding: TextSpliceEncoding::Utf16,
        },
        "2026-04-01T00:00:01Z",
    )?;
    assert_eq!(s1.text, "Hello 👋 Rust!");
    assert!(s1.unsaved_local_edits);
    assert!(s1.queued_update_id.is_none());

    // Unicode code-point splice + invalid credit card expiration triggers validation issue.
    let s2 = dev.stage(
        "doc-card",
        &DocumentSessionEdit::Batch(vec![
            DocumentSessionEdit::SpliceText {
                pos: 7, // Unicode: "Hello 👋" = 7 code points
                delete_len: 0,
                insert: " fast".to_owned(),
                encoding: TextSpliceEncoding::Unicode,
            },
            set_field("expirationDate", "not-a-date"),
        ]),
        "2026-04-01T00:00:02Z",
    )?;
    assert_eq!(s2.text, "Hello 👋 fast Rust!");
    assert!(
        s2.field_validation_issues
            .iter()
            .any(|i| i.field == "expirationDate")
    );

    // Before flush, only the birth update is in SQLite.
    let queued_before = dev.queued("doc-card")?;
    assert_eq!(queued_before.len(), 1);

    // Flush writes ONE coalesced queued delta containing both staged edits.
    let flushed = dev.mgr.flush_session_at(
        &mut dev.conn,
        &mut dev.rng,
        "doc-card",
        "2026-04-01T00:00:03Z",
        None,
    )?;
    assert!(!flushed.unsaved_local_edits);
    assert!(flushed.queued_update_id.is_some());
    let queued_after = dev.queued("doc-card")?;
    assert_eq!(queued_after.len(), 2);

    // Fixing expirationDate clears validation issues.
    let fixed = dev.save(
        "doc-card",
        &set_field("expirationDate", "2029-12"),
        "2026-04-01T00:00:04Z",
    )?;
    assert_eq!(fixed.field_validation_issues, Vec::new());

    // Close and reopen from SQLite to confirm persistence matches live state.
    assert!(dev.mgr.close_session("doc-card"));
    let reopened = dev.open(&OpenDocumentSessionOptions::new(
        "doc-card",
        42,
        "2026-04-01T00:00:05Z",
    ))?;
    assert_eq!(reopened.text, "Hello 👋 fast Rust!");
    assert_eq!(
        reopened
            .structured_fields
            .get("expirationDate")
            .map(String::as_str),
        Some("2029-12")
    );
    Ok(())
}

#[test]
fn rows_upsert_delete_reorder_and_attachments_add_replace_remove() -> TestResult {
    let mut dev = EditingDevice::new("editing-rows-atts", 11, &["c-1"])?;
    let mut opts = OpenDocumentSessionOptions::new("doc-todo", 77, "2026-04-01T00:00:00Z");
    opts.document_kind = "todo_list".to_owned();
    opts.container_id = Some("c-1".to_owned());
    let _ = dev.open(&opts)?;

    let attr = DocumentRowAttribution {
        user_id: "user-alice".to_owned(),
        at: "2026-04-01T00:01:00Z".to_owned(),
    };
    let snap = dev.save(
        "doc-todo",
        &DocumentSessionEdit::Batch(vec![
            DocumentSessionEdit::UpsertRow {
                row_id: "r1".to_owned(),
                fields: StringMap::from([("title".to_owned(), "First".to_owned())]),
                replace_all_fields: false,
                attribution: attr.clone(),
            },
            DocumentSessionEdit::UpsertRow {
                row_id: "r2".to_owned(),
                fields: StringMap::from([
                    ("title".to_owned(), "Second".to_owned()),
                    ("notes".to_owned(), "keep".to_owned()),
                ]),
                replace_all_fields: false,
                attribution: attr.clone(),
            },
            DocumentSessionEdit::UpsertRow {
                row_id: "r3".to_owned(),
                fields: StringMap::from([("title".to_owned(), "Third".to_owned())]),
                replace_all_fields: false,
                attribution: attr.clone(),
            },
        ]),
        "2026-04-01T00:01:00Z",
    )?;
    let ids: Vec<&str> = snap.rows.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec!["r1", "r2", "r3"]);

    // Replace all fields on r2 (drops "notes") and delete r1 in a single CRDT commit.
    let stops_before = crate::editing::DocumentHistoryViewer::open_from_storage(
        &mut dev.conn,
        crate::editing::DOCUMENTS_APP_KIND,
        "doc-todo",
    )?
    .ok_or("missing history viewer")?
    .stops()
    .len();
    let snap = dev.save(
        "doc-todo",
        &DocumentSessionEdit::Batch(vec![
            DocumentSessionEdit::UpsertRow {
                row_id: "r2".to_owned(),
                fields: StringMap::from([("title".to_owned(), "Second v2".to_owned())]),
                replace_all_fields: true,
                attribution: attr,
            },
            DocumentSessionEdit::DeleteRow {
                row_id: "r1".to_owned(),
            },
        ]),
        "2026-04-01T00:02:00Z",
    )?;
    let ids: Vec<&str> = snap.rows.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec!["r2", "r3"]);
    assert!(
        !snap
            .rows
            .first()
            .ok_or("r2 missing")?
            .fields
            .contains_key("notes")
    );
    let stops_after = crate::editing::DocumentHistoryViewer::open_from_storage(
        &mut dev.conn,
        crate::editing::DOCUMENTS_APP_KIND,
        "doc-todo",
    )?
    .ok_or("missing history viewer")?
    .stops()
    .len();
    // Batch commits into at most one new history stop (never N stops for N sub-edits).
    assert!(stops_after <= stops_before + 1);
    verify_attachment_mutations(&mut dev)
}

fn verify_attachment_mutations(dev: &mut EditingDevice) -> TestResult {
    // Attachments: add two, replace first (preserving order!), remove second.
    let att_a = file("slot-a", "a.pdf", "application/pdf", 100, "aa");
    let att_b = file("slot-b", "b.png", "image/png", 200, "bb");
    let _ = dev.save(
        "doc-todo",
        &DocumentSessionEdit::AddAttachments {
            attachments: vec![att_a, att_b],
            settle_deferred_initial_update: false,
        },
        "2026-04-01T00:03:00Z",
    )?;
    let snap = dev.save(
        "doc-todo",
        &DocumentSessionEdit::ReplaceAttachment {
            attachment: file("slot-a", "a-v2.pdf", "application/pdf", 150, "cc"),
            settle_deferred_initial_update: false,
        },
        "2026-04-01T00:04:00Z",
    )?;
    let slot_ids: Vec<&str> = snap
        .attachments
        .iter()
        .map(|a| a.slot_id.as_str())
        .collect();
    assert_eq!(slot_ids, vec!["slot-a", "slot-b"]);
    assert_eq!(
        snap.attachments.first().map(|a| a.name.as_str()),
        Some("a-v2.pdf")
    );

    let snap = dev.save(
        "doc-todo",
        &DocumentSessionEdit::RemoveAttachments {
            slot_ids: vec!["slot-b".to_owned()],
        },
        "2026-04-01T00:05:00Z",
    )?;
    assert_eq!(snap.attachments.len(), 1);
    assert_eq!(
        snap.attachments.first().map(|a| a.slot_id.as_str()),
        Some("slot-a")
    );
    Ok(())
}
