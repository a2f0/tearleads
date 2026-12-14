#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::create_document;
use crate::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind,
    remove_document_attachments, write_structured_fields,
};
use crate::materializer::{
    DocumentMaterializationInput, delete_document_projections, materialize_document_projections,
};

const LOCAL_ID: &str = "doc-avatar";
const PHOTO_SLOT: &str = "contact-photos:1";
const CROP_SLOT: &str = "avatar-crop:contact-photos:1";

fn attachment(slot_id: &str, name: &str, mime_type: &str, sha: char) -> DocumentAttachment {
    DocumentAttachment {
        content_sha256: sha.to_string().repeat(64),
        slot_id: slot_id.to_owned(),
        name: name.to_owned(),
        byte_length: 1024,
        mime_type: Some(mime_type.to_owned()),
    }
}

fn choose_avatar(doc: &loro::LoroDoc, slot_id: Option<&str>) {
    let patch = StringMap::from([("avatarPhotoSlotId".to_owned(), slot_id.map(str::to_owned))]);
    write_structured_fields(doc, &patch).unwrap();
}

fn materialize(conn: &mut NativeSqliteConnection, doc: &loro::LoroDoc) {
    materialize_document_projections(
        conn,
        doc,
        &DocumentMaterializationInput {
            local_id: LOCAL_ID,
            document_id: None,
            container_id: Some("ctr-1"),
            organization_id: None,
            icon: None,
            updated_at: "2026-12-12T00:00:00Z",
        },
    )
    .unwrap();
}

fn avatar_slot(conn: &mut NativeSqliteConnection) -> Option<String> {
    let result = conn
        .exec(&SqlQuery {
            sql: r#"SELECT slot_id FROM "document_avatar_projection" WHERE local_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(LOCAL_ID.to_owned())],
        })
        .unwrap();
    result
        .rows
        .first()
        .map(|row| match row.columns.get("slot_id") {
            Some(SqlValue::Text(slot)) => slot.clone(),
            other => panic!("unexpected slot value {other:?}"),
        })
}

#[test]
fn materializing_records_the_avatar_a_list_shows_and_drops_it_with_the_choice() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    let doc = create_document(b"mat-avatar").unwrap();
    initialize_document_kind(&doc, "contact").unwrap();
    let photo_sha = 'a'.to_string().repeat(64);
    add_document_attachments(
        &doc,
        &[
            attachment(PHOTO_SLOT, "face.jpg", "image/jpeg", 'a'),
            attachment(CROP_SLOT, &format!("{photo_sha}.png"), "image/png", 'c'),
        ],
    )
    .unwrap();

    // No choice yet: no row.
    materialize(&mut conn, &doc);
    assert_eq!(avatar_slot(&mut conn), None);

    // The chosen photo's current crop is what a list shows.
    choose_avatar(&doc, Some(PHOTO_SLOT));
    materialize(&mut conn, &doc);
    assert_eq!(avatar_slot(&mut conn).as_deref(), Some(CROP_SLOT));

    // Without its crop, the photo itself.
    remove_document_attachments(&doc, &[CROP_SLOT]).unwrap();
    materialize(&mut conn, &doc);
    assert_eq!(avatar_slot(&mut conn).as_deref(), Some(PHOTO_SLOT));

    // Clearing the choice, then deleting the document, leaves no row.
    choose_avatar(&doc, None);
    materialize(&mut conn, &doc);
    assert_eq!(avatar_slot(&mut conn), None);
    choose_avatar(&doc, Some(PHOTO_SLOT));
    materialize(&mut conn, &doc);
    delete_document_projections(&mut conn, LOCAL_ID).unwrap();
    assert_eq!(avatar_slot(&mut conn), None);
}
