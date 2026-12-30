//! `ListDocuments` and the enriched summaries read their extra columns in the
//! statement that reads the projection row. These tests hold both to the
//! three statements they replaced.

use std::collections::BTreeMap;

use tearleads_client::ports::{SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, get_document_projection, list_document_projections_in_container,
};
use tearleads_proto::engine::v1::{
    DocumentAvatarSummary, DocumentSummary, ListDocumentsRequest, ListDocumentsResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::TestRes;
use crate::documents::tests_proto_documents::doc_rpc;
use crate::host_bridge::HostStoragePort;
use crate::queries::commands_queries::{encode_rich_document_summaries_proto, sql_str, sql_u64};
use crate::tests_proto_dispatch::ProtoHarness;

#[path = "tests_document_security.rs"]
mod security;

const CONTAINER: &str = "ctr-list";

fn exec(h: &ProtoHarness, sql: &str, bindings: &[&str]) -> TestRes<SqlQueryResult> {
    Ok(h.host.db.borrow_mut().exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: bindings
            .iter()
            .map(|text| SqlValue::Text((*text).to_owned()))
            .collect(),
    })?)
}

fn projection_with_kind(
    h: &ProtoHarness,
    local_id: &str,
    container: &str,
    kind: &str,
    updated_at: &str,
) -> TestRes {
    exec(
        h,
        r#"INSERT INTO "document_projection"
             (local_id, document_id, container_id, organization_id, document_kind, icon, title, updated_at)
           VALUES (?1, 'srv-' || ?1, NULLIF(?2, ''), 'org-list', ?3, NULL, 'Title ' || ?1, ?4)"#,
        &[local_id, container, kind, updated_at],
    )?;
    Ok(())
}

fn projection(h: &ProtoHarness, local_id: &str, container: &str, updated_at: &str) -> TestRes {
    projection_with_kind(h, local_id, container, "note", updated_at)
}

fn document(h: &ProtoHarness, app_kind: &str, local_id: &str, level: &str, hash: &str) -> TestRes {
    exec(
        h,
        r#"INSERT INTO "documents"
             (app_kind, local_id, effective_access_level, access_state_hash, updated_at)
           VALUES (?1, ?2, ?3, NULLIF(?4, ''), '2026-01-01T00:00:00.000Z')"#,
        &[app_kind, local_id, level, hash],
    )?;
    Ok(())
}

fn history(h: &ProtoHarness, app_kind: &str, local_id: &str, created_at: &str) -> TestRes {
    exec(
        h,
        r#"INSERT INTO "document_history_updates"
             (id, app_kind, local_id, update_data, origin, created_at)
           VALUES (?1 || '/' || ?2 || '/' || ?3, ?1, ?2, 'AA==', 'local', ?3)"#,
        &[app_kind, local_id, created_at],
    )?;
    Ok(())
}

fn avatar(h: &ProtoHarness, local_id: &str, slot: &str) -> TestRes {
    exec(
        h,
        r#"INSERT INTO "document_avatar_projection" (local_id, slot_id) VALUES (?1, ?2)"#,
        &[local_id, slot],
    )?;
    Ok(())
}

/// One attachment blob row; `detached_at` is empty for an attached slot.
fn typed_blob(
    h: &ProtoHarness,
    local_id: &str,
    slot: &str,
    storage_key: &str,
    mime_type: &str,
    updated_at: &str,
    detached_at: &str,
) -> TestRes {
    exec(
        h,
        r#"INSERT INTO "document_attachment_blob_projection"
             (local_id, slot_id, blob_id, storage_key, mime_type, byte_length, content_sha256,
              updated_at, detached_at)
           VALUES (?1, ?2, 'blob-' || ?1, ?3, ?4, 2048, 'aa', ?5, NULLIF(?6, ''))"#,
        &[
            local_id,
            slot,
            storage_key,
            mime_type,
            updated_at,
            detached_at,
        ],
    )?;
    Ok(())
}

fn blob(
    h: &ProtoHarness,
    local_id: &str,
    slot: &str,
    storage_key: &str,
    detached_at: &str,
) -> TestRes {
    typed_blob(
        h,
        local_id,
        slot,
        storage_key,
        "image/png",
        "2026-01-01T00:00:00.000Z",
        detached_at,
    )
}

/// Documents that differ in every way the joined statement could get wrong.
fn seeded() -> TestRes<ProtoHarness> {
    let h = ProtoHarness::open_migrated()?;
    let t = |day: u32| format!("2026-02-{day:02}T00:00:00.000Z");

    // Full: a `documents` row, history (another app has older), and an
    // attached avatar among slots.
    projection(&h, "full", CONTAINER, &t(9))?;
    document(&h, "documents", "full", "admin", "hash-full")?;
    history(&h, "documents", "full", &t(3))?;
    history(&h, "documents", "full", &t(2))?;
    history(&h, "documents", "full", &t(5))?;
    history(&h, "contacts", "full", &t(1))?;
    avatar(&h, "full", "crop")?;
    blob(&h, "full", "photo", "key-full-photo", "")?;
    blob(&h, "full", "crop", "key-full-crop", "")?;

    // No history: created when last updated. Its avatar slot is detached.
    projection(&h, "detached", CONTAINER, &t(8))?;
    document(&h, "documents", "detached", "read", "")?;
    avatar(&h, "detached", "photo")?;
    blob(&h, "detached", "photo", "key-detached", &t(8))?;

    // No `documents` row, but an avatar; history must not be read for it.
    projection(&h, "projection-only", CONTAINER, &t(7))?;
    history(&h, "documents", "projection-only", &t(1))?;
    avatar(&h, "projection-only", "photo")?;
    blob(&h, "projection-only", "photo", "key-projection-only", "")?;

    // Another app's row and history under the same local id are not this
    // document's.
    projection(&h, "other-app", CONTAINER, &t(6))?;
    document(&h, "contacts", "other-app", "admin", "hash-other-app")?;
    history(&h, "contacts", "other-app", &t(1))?;

    // The avatar names a slot with no blob row, or one with an empty key.
    projection(&h, "no-blob", CONTAINER, &t(5))?;
    document(&h, "documents", "no-blob", "write", "hash-no-blob")?;
    avatar(&h, "no-blob", "gone")?;
    projection(&h, "empty-key", CONTAINER, &t(5))?;
    avatar(&h, "empty-key", "photo")?;
    blob(&h, "empty-key", "photo", "", "")?;

    // Same instant as the two above: ordered by local id.
    projection(&h, "a-tie", CONTAINER, &t(5))?;
    document(&h, "documents", "a-tie", "read", "")?;
    history(&h, "documents", "a-tie", &t(4))?;

    // Not in the container.
    projection(&h, "elsewhere", "ctr-other", &t(9))?;
    document(&h, "documents", "elsewhere", "admin", "hash-elsewhere")?;
    avatar(&h, "elsewhere", "photo")?;
    blob(&h, "elsewhere", "photo", "key-elsewhere", "")?;
    projection(&h, "orphan", "", &t(9))?;
    Ok(h)
}

/// The summaries as the three statements this replaced computed them: the
/// projection rows, then for those ids the `documents` rows with their first
/// history instant, then the attached avatar blobs.
fn reference_summaries(
    h: &ProtoHarness,
    docs: &[DocumentProjectionRecord],
) -> TestRes<Vec<DocumentSummary>> {
    let ids: Vec<&str> = docs.iter().map(|d| d.local_id.as_str()).collect();
    let placeholders = vec!["?"; ids.len()].join(", ");
    let mut documents = BTreeMap::new();
    let rows = exec(
        h,
        &format!(
            r#"SELECT d.local_id, d.effective_access_level, d.access_state_hash,
                 (SELECT MIN(h.created_at) FROM "document_history_updates" h
                  WHERE h.app_kind = 'documents' AND h.local_id = d.local_id) AS created_at
               FROM "documents" d
               WHERE d.app_kind = 'documents' AND d.local_id IN ({placeholders})"#
        ),
        &ids,
    )?;
    for row in &rows.rows {
        documents.insert(
            sql_str(row, "local_id").ok_or("document without a local id")?,
            (
                sql_str(row, "created_at"),
                sql_str(row, "effective_access_level"),
                sql_str(row, "access_state_hash"),
            ),
        );
    }
    let mut avatars = BTreeMap::new();
    let rows = exec(
        h,
        &format!(
            r#"SELECT av.local_id, ab.blob_id, ab.storage_key, ab.mime_type, ab.byte_length
               FROM "document_avatar_projection" av
               INNER JOIN "document_attachment_blob_projection" ab
                 ON ab.local_id = av.local_id AND ab.slot_id = av.slot_id
                AND ab.detached_at IS NULL
               WHERE av.local_id IN ({placeholders})"#
        ),
        &ids,
    )?;
    for row in &rows.rows {
        if let (Some(local_id), Some(storage_key)) =
            (sql_str(row, "local_id"), sql_str(row, "storage_key"))
        {
            avatars.insert(
                local_id,
                DocumentAvatarSummary {
                    blob_id: sql_str(row, "blob_id"),
                    storage_key,
                    mime_type: sql_str(row, "mime_type"),
                    byte_length: sql_u64(row, "byte_length"),
                },
            );
        }
    }
    Ok(docs
        .iter()
        .map(|d| {
            let (created_at, effective_access_level, access_state_hash) =
                documents.get(&d.local_id).cloned().unwrap_or_default();
            DocumentSummary {
                local_id: d.local_id.clone(),
                document_id: d.document_id.clone(),
                container_id: d.container_id.clone(),
                organization_id: d.organization_id.clone(),
                document_kind: d.document_kind.clone(),
                title: d.title.clone(),
                icon: d.icon.clone(),
                created_at: created_at.unwrap_or_else(|| d.updated_at.clone()),
                updated_at: d.updated_at.clone(),
                effective_access_level,
                access_state_hash,
                avatar: avatars.get(&d.local_id).cloned(),
            }
        })
        .collect())
}

fn list(h: &mut ProtoHarness, container_id: &str) -> TestRes<Vec<DocumentSummary>> {
    let listed: ListDocumentsResponse = h.call(
        &doc_rpc("ListDocuments"),
        &ListDocumentsRequest {
            container_id: container_id.to_owned(),
        },
    )?;
    Ok(listed.documents)
}

#[test]
fn list_documents_answers_as_the_three_statements_did() -> TestRes {
    let mut h = seeded()?;
    for container in [CONTAINER, "ctr-other", "ctr-empty"] {
        let docs = list_document_projections_in_container(&mut *h.host.db.borrow_mut(), container)?;
        let expected = reference_summaries(&h, &docs)?;
        assert_eq!(list(&mut h, container)?, expected, "{container}");
    }

    let listed = list(&mut h, CONTAINER)?;
    let ids: Vec<&str> = listed.iter().map(|d| d.local_id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "full",
            "detached",
            "projection-only",
            "other-app",
            "a-tie",
            "empty-key",
            "no-blob"
        ]
    );
    let by_id = |id: &str| listed.iter().find(|d| d.local_id == id);
    let full = by_id("full").ok_or("full")?;
    assert_eq!(full.created_at, "2026-02-02T00:00:00.000Z");
    assert_eq!(full.effective_access_level.as_deref(), Some("admin"));
    assert_eq!(full.access_state_hash.as_deref(), Some("hash-full"));
    assert_eq!(
        full.avatar,
        Some(DocumentAvatarSummary {
            blob_id: Some("blob-full".to_owned()),
            storage_key: "key-full-crop".to_owned(),
            mime_type: Some("image/png".to_owned()),
            byte_length: 2048,
        })
    );
    let detached = by_id("detached").ok_or("detached")?;
    assert_eq!(detached.created_at, detached.updated_at);
    assert_eq!(detached.effective_access_level.as_deref(), Some("read"));
    assert_eq!(detached.access_state_hash, None);
    assert_eq!(detached.avatar, None);
    let projection_only = by_id("projection-only").ok_or("projection-only")?;
    assert_eq!(projection_only.created_at, projection_only.updated_at);
    assert_eq!(projection_only.effective_access_level, None);
    assert_eq!(
        projection_only
            .avatar
            .as_ref()
            .map(|a| a.storage_key.as_str()),
        Some("key-projection-only")
    );
    let other_app = by_id("other-app").ok_or("other-app")?;
    assert_eq!(other_app.created_at, other_app.updated_at);
    assert_eq!(other_app.effective_access_level, None);
    for id in ["no-blob", "empty-key", "a-tie"] {
        assert_eq!(by_id(id).ok_or("listed")?.avatar, None, "{id}");
    }
    Ok(())
}

#[test]
fn enriched_summaries_answer_as_the_two_statements_did() -> TestRes {
    let h = seeded()?;
    let mut docs = Vec::new();
    // Every seeded document, one of them twice, in an order of the caller's.
    for id in [
        "orphan",
        "full",
        "elsewhere",
        "no-blob",
        "full",
        "projection-only",
        "detached",
        "other-app",
        "empty-key",
        "a-tie",
    ] {
        docs.push(
            get_document_projection(&mut *h.host.db.borrow_mut(), id)?.ok_or("seeded document")?,
        );
    }
    let expected = reference_summaries(&h, &docs)?;
    let mut storage = HostStoragePort::new(&h.host);
    let actual = encode_rich_document_summaries_proto(&mut storage, &docs)
        .map_err(|(code, message)| format!("{code}: {message}"))?;
    assert_eq!(actual, expected);
    let none = encode_rich_document_summaries_proto(&mut storage, &[])
        .map_err(|(code, message)| format!("{code}: {message}"))?;
    assert_eq!(none, Vec::new());
    Ok(())
}

#[test]
fn list_documents_rejects_a_corrupt_projection_row() -> TestRes {
    let mut h = seeded()?;
    exec(
        &h,
        r#"UPDATE "document_projection" SET title = x'00ff' WHERE local_id = 'full'"#,
        &[],
    )?;
    let corrupt = list_document_projections_in_container(&mut *h.host.db.borrow_mut(), CONTAINER)
        .err()
        .ok_or("the projection row decodes")?;
    let message = h.expect_err_message(
        &doc_rpc("ListDocuments"),
        &ListDocumentsRequest {
            container_id: CONTAINER.to_owned(),
        },
        ErrorCode::Internal,
    )?;
    assert!(message.contains(&corrupt.to_string()), "{message}");
    Ok(())
}

#[test]
fn image_and_pdf_documents_resolve_their_active_attachment_for_thumbnails() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let day = |d: u32| format!("2026-02-{d:02}T00:00:00.000Z");

    for (id, kind, d) in [
        ("photo", "image", 10),
        ("svg", "image", 9),
        ("pdf", "pdf", 8),
        ("pdf-bad", "pdf", 7),
        ("note", "note", 6),
        ("file", "generic_file", 5),
    ] {
        projection_with_kind(&h, id, CONTAINER, kind, &day(d))?;
    }

    for (id, slot, key, mime, d, detached) in [
        ("photo", "s1", "k-old", "image/jpeg", 1, false),
        (
            "photo",
            "s2",
            "k-new",
            "image/png; charset=binary",
            2,
            false,
        ),
        ("photo", "s3", "k-det", "image/webp", 3, true),
        ("photo", "s4", "", "image/png", 4, false),
        (
            "svg",
            "s1",
            "k-svg",
            "image/svg+xml; charset=utf-8",
            1,
            false,
        ),
        (
            "pdf",
            "s1",
            "k-pdf",
            " APPLICATION/PDF ; version=1.7 ",
            2,
            false,
        ),
        ("pdf-bad", "s1", "k-b1", "application/pdf-fake", 1, false),
        ("pdf-bad", "s2", "k-b2", "image/png", 2, false),
        ("note", "s1", "k-note", "application/pdf", 1, false),
        ("file", "s1", "k-file", "image/png", 1, false),
    ] {
        let ts = day(d);
        let det = if detached { ts.as_str() } else { "" };
        typed_blob(&h, id, slot, key, mime, &ts, det)?;
    }

    let listed = list(&mut h, CONTAINER)?;
    assert_eq!(listed.len(), 6);

    let docs = list_document_projections_in_container(&mut *h.host.db.borrow_mut(), CONTAINER)?;
    let mut storage = HostStoragePort::new(&h.host);
    let enriched = encode_rich_document_summaries_proto(&mut storage, &docs)
        .map_err(|(code, message)| format!("{code}: {message}"))?;
    assert_eq!(listed, enriched);

    let avatar_key = |id: &str| {
        listed
            .iter()
            .find(|doc| doc.local_id == id)
            .and_then(|doc| doc.avatar.as_ref())
            .map(|av| (av.storage_key.as_str(), av.mime_type.as_deref()))
    };
    assert_eq!(
        avatar_key("photo"),
        Some(("k-new", Some("image/png; charset=binary")))
    );
    assert_eq!(
        avatar_key("pdf"),
        Some(("k-pdf", Some(" APPLICATION/PDF ; version=1.7 ")))
    );
    for id in ["svg", "pdf-bad", "note", "file"] {
        assert_eq!(avatar_key(id), None, "{id}");
    }
    Ok(())
}
