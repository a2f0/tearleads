#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::calendar::query_calendar_items_overlapping;
use tearleads_client::repos::documents::list_document_projections_in_container;
use tearleads_client::repos::search::search_documents_hybrid;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::create_document;
use crate::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, RawFieldValue, add_document_attachments,
    initialize_document_kind, remove_document_attachments, set_document_text, upsert_document_row,
    write_structured_fields,
};
use crate::materializer::{
    DocumentMaterializationInput, delete_document_projections, materialize_document_projections,
};
use crate::projectors::{
    ALL_REGISTERED_DOCUMENT_KINDS, extract_document_calendar_projection,
    extract_document_search_projection, project_document_state, project_loro_document,
};
use crate::test_support::TempTestDir;

fn fields_from(pairs: &[(&str, &str)]) -> StringMap<RawFieldValue> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), RawFieldValue::String((*v).to_owned())))
        .collect()
}

/// The title of an empty document of each kind, in the order of `ALL_REGISTERED_DOCUMENT_KINDS`.
const UNTITLED_TITLES: [&str; ALL_REGISTERED_DOCUMENT_KINDS.len()] = [
    "Untitled note",
    "Untitled contact",
    "Untitled driver's license",
    "Untitled credit card",
    "Untitled passport",
    "Untitled birth certificate",
    "Untitled insurance policy",
    "Untitled license",
    "Untitled .env file",
    "Untitled passcode",
    "Blood Pressure Tracker",
    "Untitled eyeglass prescription",
    "Untitled medication",
    "Weight Tracker",
    "Untitled to-do list",
    "Untitled calendar",
    "Untitled tool",
    "Untitled appliance",
    "Untitled vehicle",
    "Untitled JSON file",
    "Untitled image",
    "Untitled audio",
    "Untitled video",
    "Untitled PDF",
    "Untitled file",
    "Organization Profile",
];

#[test]
fn all_26_registered_document_kinds_project_titles_and_fallbacks() {
    let empty = StringMap::new();
    for (&kind, title) in ALL_REGISTERED_DOCUMENT_KINDS.iter().zip(UNTITLED_TITLES) {
        let state = project_document_state(kind, "", &empty, &[]);
        assert_eq!(state.document_kind, kind);
        assert_eq!(state.title, title, "{kind}");
        assert_eq!(state.field_validation_issues.len(), 0);
    }

    // Spot-check specialized title formatting rules across kinds.
    let cc = project_document_state(
        "credit_card",
        "",
        &fields_from(&[
            ("issuer", "Chase"),
            ("cardNumber", "4111-1111-1111-4242"),
            ("cvvCode", "999"),
            ("expirationDate", "2028-02"),
        ]),
        &[],
    );
    assert_eq!(cc.title, "Chase ending in 4242");
    let cc_search = extract_document_search_projection(&cc, &[], &[]).unwrap();
    assert!(!cc_search.structured_text.contains("4242"));
    assert!(!cc_search.structured_text.contains("999"));
    let cc_cal = extract_document_calendar_projection(&cc, &[]).unwrap();
    assert_eq!(cc_cal.items.len(), 1);
    assert_eq!(cc_cal.items[0].start_date, "2028-02-29");
    assert_eq!(cc_cal.items[0].title, "Chase ending in 4242 expires");

    let ins = project_document_state(
        "insurance_policy",
        "",
        &fields_from(&[
            ("insurer", "Acme"),
            ("policyType", "health"),
            ("rxBin", "12345"),
        ]),
        &[],
    );
    assert_eq!(ins.title, "Acme Health Insurance");
    assert_eq!(ins.field_validation_issues.len(), 1);
    assert_eq!(ins.field_validation_issues[0].field, "rxBin");

    let rx = project_document_state(
        "eyeglass_prescription",
        "",
        &fields_from(&[("patientName", "Ada"), ("issueDate", "2026-01-15")]),
        &[],
    );
    assert_eq!(rx.title, "Eyeglass Prescription Ada \u{00b7} 2026-01-15");

    let pass = project_document_state(
        "passcode",
        "",
        &fields_from(&[
            ("url", "https://Vault.Example.COM:8443/login"),
            ("password", "super-secret-pw"),
            ("otp", "JBSWY3DPEHPK3PXP"),
        ]),
        &[],
    );
    assert_eq!(pass.title, "vault.example.com");
    let pass_search = extract_document_search_projection(&pass, &[], &[]).unwrap();
    assert!(!pass_search.structured_text.contains("super-secret-pw"));
    assert!(!pass_search.structured_text.contains("JBSWY3DPEHPK3PXP"));

    // Avatar photo passthrough applies to photo-slot kinds (contact, tool, appliance, vehicle).
    for kind in ["contact", "tool", "appliance", "vehicle"] {
        let state = project_document_state(
            kind,
            "",
            &fields_from(&[("avatarPhotoSlotId", "slot-avatar")]),
            &[],
        );
        assert_eq!(
            state
                .structured_fields
                .get("avatarPhotoSlotId")
                .map(String::as_str),
            Some("slot-avatar")
        );
    }

    // Hidden organization_profile yields no search or calendar projection.
    let org = project_document_state(
        "organization_profile",
        "hidden",
        &fields_from(&[("name", "Acme Corp")]),
        &[],
    );
    assert_eq!(org.title, "Acme Corp");
    assert!(extract_document_search_projection(&org, &[], &[]).is_none());
    assert!(extract_document_calendar_projection(&org, &[]).is_none());
}

fn seed_contact_doc() -> loro::LoroDoc {
    let doc = create_document(b"mat-contact").unwrap();
    initialize_document_kind(&doc, "contact").unwrap();
    let mut patch = StringMap::new();
    patch.insert("firstName".to_owned(), Some("Grace".to_owned()));
    patch.insert("lastName".to_owned(), Some("Hopper".to_owned()));
    patch.insert("birthday".to_owned(), Some("1906-12-09".to_owned()));
    patch.insert("userId".to_owned(), Some("user-grace".to_owned()));
    patch.insert(
        "encapsulationPublicKey".to_owned(),
        Some("pk-grace-secret".to_owned()),
    );
    patch.insert("isSelf".to_owned(), Some("true".to_owned()));
    write_structured_fields(&doc, &patch).unwrap();
    set_document_text(&doc, "COBOL compiler pioneer").unwrap();
    add_document_attachments(
        &doc,
        &[DocumentAttachment {
            content_sha256: "c".repeat(64),
            slot_id: "photo-1".to_owned(),
            name: "admiral.jpg".to_owned(),
            byte_length: 4096,
            mime_type: Some("image/jpeg".to_owned()),
        }],
    )
    .unwrap();
    doc
}

fn seed_calendar_doc() -> loro::LoroDoc {
    let doc = create_document(b"mat-calendar").unwrap();
    initialize_document_kind(&doc, "calendar").unwrap();
    let mut patch = StringMap::new();
    patch.insert("calendarName".to_owned(), Some("Eng Releases".to_owned()));
    patch.insert("color".to_owned(), Some("teal".to_owned()));
    patch.insert("timeZone".to_owned(), Some("America/New_York".to_owned()));
    write_structured_fields(&doc, &patch).unwrap();
    let mut row = StringMap::new();
    row.insert("title".to_owned(), "Rust Cutover".to_owned());
    row.insert("startDate".to_owned(), "2026-07-10".to_owned());
    row.insert("allDay".to_owned(), "false".to_owned());
    row.insert("startTime".to_owned(), "09:30".to_owned());
    row.insert("endTime".to_owned(), "10:30".to_owned());
    row.insert("repeat".to_owned(), "weekly".to_owned());
    row.insert("repeatInterval".to_owned(), "2".to_owned());
    row.insert("exdates".to_owned(), "2026-07-24,2026-07-17".to_owned());
    upsert_document_row(
        &doc,
        "ev-1",
        &row,
        &DocumentRowAttribution {
            user_id: "u1".to_owned(),
            at: "2026-01-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    doc
}

#[test]
fn materializer_persists_contact_calendar_fts5_and_cleans_up_on_chacha20_sqlite() {
    let dir = TempTestDir::new("mat-sqlite");
    let db_path = dir.path().join("engine.db");
    let path_str = db_path.to_str().unwrap();
    let key = [0x44_u8; 32];

    let mut conn = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();

    let contact_doc = seed_contact_doc();
    let summary = materialize_document_projections(
        &mut conn,
        &contact_doc,
        &DocumentMaterializationInput {
            local_id: "doc-contact",
            document_id: Some("srv-contact"),
            container_id: Some("ctr-1"),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: "2026-01-05T00:00:00Z",
        },
    )
    .unwrap();
    assert_eq!(summary.title, "Grace Hopper");
    assert!(summary.search_indexed);
    assert_eq!(summary.calendar_item_count, 1);
    assert!(summary.contact_projected);

    assert_eq!(
        list_document_projections_in_container(&mut conn, "ctr-1")
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        search_documents_hybrid(&mut conn, "Hopper", 10).unwrap(),
        vec!["doc-contact"]
    );
    assert_eq!(
        search_documents_hybrid(&mut conn, "admiral", 10).unwrap(),
        vec!["doc-contact"]
    );
    // Secret key and userId must never appear in FTS5 search index.
    assert_eq!(
        search_documents_hybrid(&mut conn, "pk-grace-secret", 10)
            .unwrap()
            .len(),
        0
    );
    let contact_rows = conn
        .exec(&SqlQuery {
            sql: r#"SELECT first_name, is_self, user_id, encapsulation_public_key FROM "contact_projection" WHERE local_id = 'doc-contact'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(contact_rows.rows.len(), 1);
    assert_eq!(
        contact_rows.rows[0].columns.get("is_self"),
        Some(&SqlValue::Integer(1))
    );

    let cal_doc = seed_calendar_doc();
    assert_eq!(
        project_loro_document(&cal_doc)
            .field_validation_issues
            .len(),
        0
    );
    let cal_summary = materialize_document_projections(
        &mut conn,
        &cal_doc,
        &DocumentMaterializationInput {
            local_id: "doc-cal",
            document_id: Some("srv-cal"),
            container_id: Some("ctr-1"),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: "2026-01-06T00:00:00Z",
        },
    )
    .unwrap();
    assert_eq!(cal_summary.calendar_item_count, 1);
    let july_items =
        query_calendar_items_overlapping(&mut conn, "2026-07-01", "2026-07-31").unwrap();
    assert_eq!(july_items.len(), 2); // Grace's yearly birthday + Rust Cutover event
    let cutover = july_items.iter().find(|i| i.local_id == "doc-cal").unwrap();
    assert_eq!(cutover.exdates, "2026-07-17,2026-07-24");
    assert_eq!(cutover.time_zone.as_deref(), Some("America/New_York"));

    // Materializing a note with zero attachments or removing the last attachment
    // must stamp `attachment_names = "{}"` (never `NULL`).
    assert_empty_attachment_names_json(&mut conn, &contact_doc);

    // Deleting projections cleans up every table cleanly and passes VACUUM + FTS5 integrity-check.
    assert_projections_deleted(&mut conn, "doc-contact");
    verify_fts5_integrity(&mut conn);
}

fn assert_projections_deleted(conn: &mut NativeSqliteConnection, local_id: &str) {
    delete_document_projections(conn, local_id).unwrap();
    assert_eq!(
        search_documents_hybrid(conn, "Hopper", 10).unwrap().len(),
        0
    );
    for table in [
        "contact_projection",
        "document_projection",
        "document_projection_text",
        "document_calendar_index",
        "document_calendar_items",
    ] {
        let remaining = conn
            .exec(&SqlQuery {
                sql: format!(r#"SELECT 1 FROM "{table}" WHERE local_id = ?1"#),
                bindings: vec![SqlValue::Text(local_id.to_owned())],
            })
            .unwrap();
        assert_eq!(
            remaining.rows.len(),
            0,
            "{table} should be empty after delete"
        );
    }
}

fn assert_empty_attachment_names_json(
    conn: &mut NativeSqliteConnection,
    contact_doc: &loro::LoroDoc,
) {
    let note_doc = create_document(b"mat-note-empty-att").unwrap();
    set_document_text(&note_doc, "Plain note without attachments").unwrap();
    materialize_document_projections(
        conn,
        &note_doc,
        &DocumentMaterializationInput {
            local_id: "doc-note",
            document_id: None,
            container_id: Some("ctr-1"),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: "2026-01-07T00:00:00Z",
        },
    )
    .unwrap();
    let note_att = conn
        .exec(&SqlQuery {
            sql: r#"SELECT attachment_names FROM "document_projection_text" WHERE local_id = 'doc-note'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        note_att.rows[0].columns.get("attachment_names"),
        Some(&SqlValue::Text("{}".to_owned()))
    );

    remove_document_attachments(contact_doc, &["photo-1"]).unwrap();
    materialize_document_projections(
        conn,
        contact_doc,
        &DocumentMaterializationInput {
            local_id: "doc-contact",
            document_id: Some("srv-contact"),
            container_id: Some("ctr-1"),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: "2026-01-08T00:00:00Z",
        },
    )
    .unwrap();
    let cleared_att = conn
        .exec(&SqlQuery {
            sql: r#"SELECT attachment_names FROM "document_projection_text" WHERE local_id = 'doc-contact'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        cleared_att.rows[0].columns.get("attachment_names"),
        Some(&SqlValue::Text("{}".to_owned()))
    );
}

struct FailOnContactUpsert<'a> {
    inner: &'a mut NativeSqliteConnection,
}

impl StoragePort for FailOnContactUpsert<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.contains(r#"INSERT INTO "contact_projection""#) {
            return Err(PortError::Io(
                "injected contact_projection failure".to_owned(),
            ));
        }
        self.inner.exec(query)
    }

    fn exec_many(&mut self, sql: &str, bindings_batch: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        self.inner.exec_many(sql, bindings_batch)
    }
}

#[test]
fn materializer_rolls_back_all_projection_tables_atomically_on_mid_write_failure() {
    let dir = TempTestDir::new("mat-rollback");
    let db_path = dir.path().join("rollback.db");
    let key = [0x66_u8; 32];
    let mut conn =
        NativeSqliteConnection::open_persistent(db_path.to_str().unwrap(), &key).unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();

    // Commit an initial contact document ("Grace Hopper", birthday 1906-12-09).
    let grace_doc = seed_contact_doc();
    let input = DocumentMaterializationInput {
        local_id: "doc-atomic",
        document_id: Some("srv-atomic"),
        container_id: Some("ctr-atomic"),
        organization_id: Some("org-1"),
        icon: None,
        updated_at: "2026-01-05T00:00:00Z",
    };
    materialize_document_projections(&mut conn, &grace_doc, &input).unwrap();

    // Prepare an updated contact document ("Ada Lovelace", birthday 1815-12-10)
    // and inject a storage failure on the final `contact_projection` upsert.
    let ada_doc = create_document(b"mat-ada-rollback").unwrap();
    initialize_document_kind(&ada_doc, "contact").unwrap();
    let mut patch = StringMap::new();
    patch.insert("firstName".to_owned(), Some("Ada".to_owned()));
    patch.insert("lastName".to_owned(), Some("Lovelace".to_owned()));
    patch.insert("birthday".to_owned(), Some("1815-12-10".to_owned()));
    write_structured_fields(&ada_doc, &patch).unwrap();
    set_document_text(&ada_doc, "Analytical Engine").unwrap();

    let mut failing = FailOnContactUpsert { inner: &mut conn };
    let err = materialize_document_projections(&mut failing, &ada_doc, &input).unwrap_err();
    assert!(
        err.to_string()
            .contains("injected contact_projection failure"),
        "unexpected error: {err}"
    );

    // Every table written before `contact_projection` (document_projection,
    // search + FTS5, calendar + FTS5, contact_projection) must still reflect
    // Grace Hopper untouched, with zero partial Ada Lovelace rows.
    let projections = list_document_projections_in_container(&mut conn, "ctr-atomic").unwrap();
    assert_eq!(projections.len(), 1);
    assert_eq!(projections[0].title, "Grace Hopper");

    assert_eq!(
        search_documents_hybrid(&mut conn, "Hopper", 10).unwrap(),
        vec!["doc-atomic"]
    );
    assert_eq!(
        search_documents_hybrid(&mut conn, "Lovelace", 10)
            .unwrap()
            .len(),
        0
    );

    let cal_items =
        query_calendar_items_overlapping(&mut conn, "2026-01-01", "2026-12-31").unwrap();
    assert_eq!(cal_items.len(), 1);
    assert_eq!(cal_items[0].start_date, "1906-12-09");
    assert_eq!(cal_items[0].title, "Grace Hopper's Birthday");

    let contact_rows = conn
        .exec(&SqlQuery {
            sql: r#"SELECT first_name FROM "contact_projection" WHERE local_id = 'doc-atomic'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        contact_rows.rows[0].columns.get("first_name"),
        Some(&SqlValue::Text("Grace".to_owned()))
    );
    verify_fts5_integrity(&mut conn);
}

fn verify_fts5_integrity(conn: &mut NativeSqliteConnection) {
    conn.exec(&SqlQuery {
        sql: "VACUUM".to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    for fts in [
        "document_search_fts_word",
        "document_search_fts_trigram",
        "document_calendar_items_fts_word",
        "document_calendar_items_fts_trigram",
    ] {
        conn.exec(&SqlQuery {
            sql: format!(r#"INSERT INTO "{fts}" ("{fts}") VALUES ('integrity-check')"#),
            bindings: Vec::new(),
        })
        .unwrap();
    }
}
