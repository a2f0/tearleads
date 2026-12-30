use tearleads_client::ports::{PortError, RngPort};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::search::search_documents_hybrid;
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::{DocumentAttachment, DocumentRowAttribution};
use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager,
    OpenDocumentSessionOptions, TextSpliceEncoding,
};
use crate::projectors::ALL_REGISTERED_DOCUMENT_KINDS;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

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

pub(crate) fn seed_container(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    upsert_container(
        conn,
        &ContainerRecord {
            id: id.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: None,
            metadata_document_id: None,
            system_slot: None,
            display_name: Some("Workspace".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: true,
            local_created_at: "2026-04-01T00:00:00Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00Z".to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    Ok(())
}

#[test]
fn interactive_sessions_cover_all_26_registered_document_kinds()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-all-26");
    let mut conn = open_chacha_db(&dir, "all26.db", 0x11);
    let mut rng = SeqRng(1);
    seed_container(&mut conn, "c-root")?;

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
        opts.create_if_missing = true;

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
fn incremental_text_splices_stage_coalescing_and_validation_issues()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-splice-coalesce");
    let mut conn = open_chacha_db(&dir, "splice.db", 0x12);
    let mut rng = TestRng(7);
    seed_container(&mut conn, "c-1")?;

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-card", 42, "2026-04-01T00:00:00Z");
    opts.document_kind = "credit_card".to_owned();
    opts.container_id = Some("c-1".to_owned());
    opts.create_if_missing = true;
    opts.initial_text = Some("Hello 👋 world".to_owned());
    let created = mgr.open_session(&mut conn, &mut rng, &opts)?;
    assert_eq!(created.text, "Hello 👋 world");

    // Stage multiple keystroke edits in memory without hitting SQLite.
    let s1 = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-card",
        &DocumentSessionEdit::SpliceText {
            pos: 8, // UTF-16: "Hello " (6) + "👋" (2) = 8
            delete_len: 6,
            insert: " Rust!".to_owned(),
            encoding: TextSpliceEncoding::Utf16,
        },
        DocumentSessionCommitMode::StageOnly,
        "2026-04-01T00:00:01Z",
    )?;
    assert_eq!(s1.text, "Hello 👋 Rust!");
    assert!(s1.unsaved_local_edits);
    assert!(s1.queued_update_id.is_none());

    // Unicode code-point splice + invalid credit card expiration triggers validation issue.
    let s2 = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-card",
        &DocumentSessionEdit::Batch(vec![
            DocumentSessionEdit::SpliceText {
                pos: 7, // Unicode: "Hello 👋" = 7 code points
                delete_len: 0,
                insert: " fast".to_owned(),
                encoding: TextSpliceEncoding::Unicode,
            },
            DocumentSessionEdit::SetField {
                key: "expirationDate".to_owned(),
                value: Some("not-a-date".to_owned()),
            },
        ]),
        DocumentSessionCommitMode::StageOnly,
        "2026-04-01T00:00:02Z",
    )?;
    assert_eq!(s2.text, "Hello 👋 fast Rust!");
    assert!(
        s2.field_validation_issues
            .iter()
            .any(|i| i.field == "expirationDate")
    );

    // Before flush, only the birth update is in SQLite.
    let queued_before = list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, "doc-card")?;
    assert_eq!(queued_before.len(), 1);

    // Flush writes ONE coalesced queued delta containing both staged edits.
    let flushed = mgr.flush_session(&mut conn, &mut rng, "doc-card", "2026-04-01T00:00:03Z")?;
    assert!(!flushed.unsaved_local_edits);
    assert!(flushed.queued_update_id.is_some());
    let queued_after = list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, "doc-card")?;
    assert_eq!(queued_after.len(), 2);

    // Fixing expirationDate clears validation issues.
    let fixed = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-card",
        &DocumentSessionEdit::SetField {
            key: "expirationDate".to_owned(),
            value: Some("2029-12".to_owned()),
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:00:04Z",
    )?;
    assert_eq!(fixed.field_validation_issues, Vec::new());

    // Close and reopen from SQLite to confirm persistence matches live state.
    assert!(mgr.close_session("doc-card"));
    let reopened = mgr.open_session(
        &mut conn,
        &mut rng,
        &OpenDocumentSessionOptions::new("doc-card", 42, "2026-04-01T00:00:05Z"),
    )?;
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
fn rows_upsert_delete_reorder_and_attachments_add_replace_remove()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-rows-atts");
    let mut conn = open_chacha_db(&dir, "rows.db", 0x13);
    let mut rng = TestRng(11);
    seed_container(&mut conn, "c-1")?;

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-todo", 77, "2026-04-01T00:00:00Z");
    opts.document_kind = "todo_list".to_owned();
    opts.container_id = Some("c-1".to_owned());
    opts.create_if_missing = true;
    let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;

    let attr = DocumentRowAttribution {
        user_id: "user-alice".to_owned(),
        at: "2026-04-01T00:01:00Z".to_owned(),
    };
    let snap = mgr.apply_edit(
        &mut conn,
        &mut rng,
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
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:01:00Z",
    )?;
    let ids: Vec<&str> = snap.rows.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec!["r1", "r2", "r3"]);

    // Replace all fields on r2 (drops "notes") and delete r1 in a single CRDT commit.
    let stops_before = crate::editing::DocumentHistoryViewer::open_from_storage(
        &mut conn,
        crate::editing::DOCUMENTS_APP_KIND,
        "doc-todo",
    )?
    .ok_or("missing history viewer")?
    .stops()
    .len();
    let snap = mgr.apply_edit(
        &mut conn,
        &mut rng,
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
        DocumentSessionCommitMode::Immediate,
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
        &mut conn,
        crate::editing::DOCUMENTS_APP_KIND,
        "doc-todo",
    )?
    .ok_or("missing history viewer")?
    .stops()
    .len();
    // Batch commits into at most one new history stop (never N stops for N sub-edits).
    assert!(stops_after <= stops_before + 1);
    verify_attachment_mutations(&mut conn, &mut rng, &mut mgr)
}

fn verify_attachment_mutations(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
    mgr: &mut DocumentSessionManager,
) -> Result<(), Box<dyn std::error::Error>> {
    // Attachments: add two, replace first (preserving order!), remove second.
    let att_a = DocumentAttachment {
        slot_id: "slot-a".to_owned(),
        name: "a.pdf".to_owned(),
        mime_type: Some("application/pdf".to_owned()),
        byte_length: 100,
        content_sha256: "aa".repeat(32),
    };
    let att_b = DocumentAttachment {
        slot_id: "slot-b".to_owned(),
        name: "b.png".to_owned(),
        mime_type: Some("image/png".to_owned()),
        byte_length: 200,
        content_sha256: "bb".repeat(32),
    };
    let _ = mgr.apply_edit(
        conn,
        rng,
        "doc-todo",
        &DocumentSessionEdit::AddAttachments {
            attachments: vec![att_a, att_b],
            settle_deferred_initial_update: false,
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:03:00Z",
    )?;
    let snap = mgr.apply_edit(
        conn,
        rng,
        "doc-todo",
        &DocumentSessionEdit::ReplaceAttachment {
            attachment: DocumentAttachment {
                slot_id: "slot-a".to_owned(),
                name: "a-v2.pdf".to_owned(),
                mime_type: Some("application/pdf".to_owned()),
                byte_length: 150,
                content_sha256: "cc".repeat(32),
            },
            settle_deferred_initial_update: false,
        },
        DocumentSessionCommitMode::Immediate,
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

    let snap = mgr.apply_edit(
        conn,
        rng,
        "doc-todo",
        &DocumentSessionEdit::RemoveAttachments {
            slot_ids: vec!["slot-b".to_owned()],
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:05:00Z",
    )?;
    assert_eq!(snap.attachments.len(), 1);
    assert_eq!(
        snap.attachments.first().map(|a| a.slot_id.as_str()),
        Some("slot-a")
    );
    Ok(())
}
