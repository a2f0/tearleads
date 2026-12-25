#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::blob_thumbnails::{
    BlobThumbnailStatus, MAX_THUMBNAIL_RETRY_ATTEMPTS, THUMBNAIL_RETRY_DELAYS_MS,
    clear_blob_thumbnails, count_blobs_needing_thumbnails, get_blob_thumbnail,
    list_blobs_needing_thumbnails, mark_blob_thumbnail_non_ready, record_blob_thumbnail_outcome,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

fn open_db_with_pdf_and_svg() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_765_000_000_000).unwrap();
    db.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_pending_attachments"
                  (local_id, slot_id, storage_key, name, mime_type, byte_length, content_sha256, created_at, requeued)
                VALUES
                  ('doc-1', 's1', 'k-pdf', 'doc.pdf', 'application/pdf', 4096, 'aa', '2026-04-01T00:00:00.000Z', 0),
                  ('doc-1', 's2', 'k-svg', 'icon.svg', 'image/svg+xml; charset=utf-8', 120, 'bb', '2026-04-01T00:00:00.000Z', 0)"#
            .to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    db
}

#[test]
fn blob_thumbnails_retry_budget_renderer_version_and_clear() {
    let mut db = open_db_with_pdf_and_svg();

    let initial = list_blobs_needing_thumbnails(&mut db, None, 10, 1, 1_000).unwrap();
    assert_eq!(initial.len(), 1);
    assert_eq!(initial[0].storage_key, "k-pdf");
    assert_eq!(initial[0].byte_length, 4096);
    assert_eq!(
        count_blobs_needing_thumbnails(&mut db, 1, 1_000).unwrap(),
        1
    );

    let a1 = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Retryable,
        None,
        1,
        1_000,
    )
    .unwrap();
    assert_eq!(a1.status, BlobThumbnailStatus::Retryable);
    assert_eq!(a1.attempt_count, 1);
    assert_eq!(
        a1.next_retry_at_ms,
        Some(1_000 + THUMBNAIL_RETRY_DELAYS_MS[0])
    );
    assert_eq!(
        count_blobs_needing_thumbnails(&mut db, 1, 1_000 + 1_000).unwrap(),
        0
    );
    assert_eq!(
        count_blobs_needing_thumbnails(&mut db, 1, 1_000 + THUMBNAIL_RETRY_DELAYS_MS[0]).unwrap(),
        1
    );

    let t2 = 1_000 + THUMBNAIL_RETRY_DELAYS_MS[0];
    let a2 = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Retryable,
        None,
        1,
        t2,
    )
    .unwrap();
    assert_eq!(a2.status, BlobThumbnailStatus::Retryable);
    assert_eq!(a2.attempt_count, 2);
    assert_eq!(a2.next_retry_at_ms, Some(t2 + THUMBNAIL_RETRY_DELAYS_MS[1]));

    let t3 = t2 + THUMBNAIL_RETRY_DELAYS_MS[1];
    let a3 = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Retryable,
        None,
        1,
        t3,
    )
    .unwrap();
    assert_eq!(a3.status, BlobThumbnailStatus::Unrenderable);
    assert_eq!(a3.attempt_count, MAX_THUMBNAIL_RETRY_ATTEMPTS);
    assert_eq!(a3.next_retry_at_ms, None);
    assert_eq!(
        count_blobs_needing_thumbnails(&mut db, 1, t3 + 9_999_999).unwrap(),
        0
    );
    assert_eq!(
        count_blobs_needing_thumbnails(&mut db, 2, t3 + 1).unwrap(),
        1
    );

    assert_eq!(clear_blob_thumbnails(&mut db).unwrap(), 1);
    assert_eq!(clear_blob_thumbnails(&mut db).unwrap(), 0);
    assert_eq!(
        count_blobs_needing_thumbnails(&mut db, 1, t3 + 1).unwrap(),
        1
    );
}

#[test]
fn blob_thumbnails_late_retryable_does_not_clobber_settled_and_mark_non_ready() {
    let mut db = open_db_with_pdf_and_svg();
    let settled = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Unrenderable,
        None,
        1,
        1_000,
    )
    .unwrap();

    // Late retryable under same or older version does not reopen settled unrenderable.
    let late_unrenderable = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Retryable,
        None,
        1,
        1_010,
    )
    .unwrap();
    assert_eq!(late_unrenderable, settled);
    assert_eq!(get_blob_thumbnail(&mut db, "k-pdf").unwrap(), Some(settled));

    // A newer renderer version (v2) retrying a v1 unrenderable row starts a fresh retry budget.
    let v2_retry = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Retryable,
        None,
        2,
        1_015,
    )
    .unwrap();
    assert_eq!(v2_retry.status, BlobThumbnailStatus::Retryable);
    assert_eq!(v2_retry.renderer_version, 2);
    assert_eq!(v2_retry.attempt_count, 1);
    assert_eq!(
        v2_retry.next_retry_at_ms,
        Some(1_015 + THUMBNAIL_RETRY_DELAYS_MS[0])
    );
    assert_eq!(
        count_blobs_needing_thumbnails(&mut db, 2, 1_016).unwrap(),
        0
    );

    // Late retryable under same or older version does not clobber ready.
    let ready = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Ready,
        Some("image/webp".to_owned()),
        2,
        1_020,
    )
    .unwrap();
    let late_ready = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Retryable,
        None,
        2,
        1_030,
    )
    .unwrap();
    assert_eq!(late_ready, ready);
    assert_eq!(get_blob_thumbnail(&mut db, "k-pdf").unwrap(), Some(ready));

    // Marking a ready row non-ready makes it immediately eligible again.
    assert!(mark_blob_thumbnail_non_ready(&mut db, "k-pdf").unwrap());
    assert!(!mark_blob_thumbnail_non_ready(&mut db, "k-pdf").unwrap());
    assert_eq!(
        get_blob_thumbnail(&mut db, "k-pdf")
            .unwrap()
            .unwrap()
            .status,
        BlobThumbnailStatus::Retryable
    );
    assert_eq!(
        count_blobs_needing_thumbnails(&mut db, 2, 1_031).unwrap(),
        1
    );
}

#[test]
fn blob_thumbnails_older_renderer_version_never_overwrites_newer_row() {
    let mut db = open_db_with_pdf_and_svg();

    // Newer retryable row at version 2 (attempt 2).
    let _ = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Retryable,
        None,
        2,
        1_000,
    )
    .unwrap();
    let v2_retry = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Retryable,
        None,
        2,
        2_000,
    )
    .unwrap();
    assert_eq!(v2_retry.attempt_count, 2);
    // An older renderer (v1) must not see a due v2 retryable row as a candidate.
    assert_eq!(
        count_blobs_needing_thumbnails(&mut db, 1, 2_000 + THUMBNAIL_RETRY_DELAYS_MS[1] + 1)
            .unwrap(),
        0
    );
    assert_eq!(
        count_blobs_needing_thumbnails(&mut db, 2, 2_000 + THUMBNAIL_RETRY_DELAYS_MS[1] + 1)
            .unwrap(),
        1
    );

    // Older version 1 outcomes (Retryable, Ready, Unrenderable) are all ignored.
    for (status, mime) in [
        (BlobThumbnailStatus::Retryable, None),
        (BlobThumbnailStatus::Ready, Some("image/webp".to_owned())),
        (BlobThumbnailStatus::Unrenderable, None),
    ] {
        let res = record_blob_thumbnail_outcome(&mut db, "k-pdf", status, mime, 1, 3_000).unwrap();
        assert_eq!(res, v2_retry);
        assert_eq!(
            get_blob_thumbnail(&mut db, "k-pdf").unwrap(),
            Some(v2_retry.clone())
        );
    }

    // Newer ready row at version 2 is also immune to older version 1 outcomes.
    let v2_ready = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Ready,
        Some("image/webp".to_owned()),
        2,
        4_000,
    )
    .unwrap();
    let stale_unrenderable = record_blob_thumbnail_outcome(
        &mut db,
        "k-pdf",
        BlobThumbnailStatus::Unrenderable,
        None,
        1,
        5_000,
    )
    .unwrap();
    assert_eq!(stale_unrenderable, v2_ready);
    assert_eq!(
        get_blob_thumbnail(&mut db, "k-pdf").unwrap(),
        Some(v2_ready)
    );
}
