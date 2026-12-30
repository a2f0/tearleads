//! Tests of the document fingerprints: what changes them, and that the rows
//! they stand for can be read by shard.

use std::collections::BTreeMap;

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;
use tearleads_proto::engine::v1::{
    DigestDocumentFoldersRequest, DigestDocumentFoldersResponse, DigestDocumentsRequest,
    DigestDocumentsResponse, DocumentFolderDigest, ListAllDocumentsRequest,
    ListAllDocumentsResponse, SaveDocumentRequest, SaveDocumentResponse, StringListFilter,
};

use crate::containers::tests_proto_containers::{TestRes, boot_root, create_child};
use crate::documents::tests_proto_documents::doc_rpc;
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;

const DIGEST: &str = "tearleads.engine.v1.EngineQueryService/DigestDocuments";
const FOLDERS: &str = "tearleads.engine.v1.EngineQueryService/DigestDocumentFolders";
const LIST: &str = "tearleads.engine.v1.EngineQueryService/ListAllDocuments";

fn save(h: &mut ProtoHarness, container_id: &str, local_id: &str, kind: &str) -> TestRes<()> {
    let mut req = SaveDocumentRequest::default();
    local_id.clone_into(&mut req.local_id);
    req.document_id = Some(format!("remote-{local_id}"));
    req.container_id = Some(container_id.to_owned());
    req.organization_id = Some("org-d".to_owned());
    req.document_kind = Some(kind.to_owned());
    req.text = Some(local_id.to_owned());
    "query-digest-seed".clone_into(&mut req.runtime_peer_seed);
    let _: SaveDocumentResponse = h.call(&doc_rpc("SaveDocument"), &req)?;
    Ok(())
}

fn sql(h: &ProtoHarness, statement: &str) -> TestRes<()> {
    HostStoragePort::new(&h.host).exec(&SqlQuery {
        sql: statement.to_owned(),
        bindings: Vec::new(),
    })?;
    Ok(())
}

fn folders(h: &mut ProtoHarness) -> TestRes<BTreeMap<String, DocumentFolderDigest>> {
    let res: DigestDocumentFoldersResponse =
        h.call(FOLDERS, &DigestDocumentFoldersRequest::default())?;
    Ok(res
        .folders
        .into_iter()
        .map(|folder| (folder.container_id.clone().unwrap_or_default(), folder))
        .collect())
}

/// `(shard, count, content)` of the documents that match.
fn shards(
    h: &mut ProtoHarness,
    container_id: Option<&str>,
    kind: Option<&str>,
) -> TestRes<Vec<(String, u64, String)>> {
    let res: DigestDocumentsResponse = h.call(
        DIGEST,
        &DigestDocumentsRequest {
            container_id: container_id.map(str::to_owned),
            document_kind: kind.map(str::to_owned),
        },
    )?;
    Ok(res
        .shards
        .into_iter()
        .map(|s| (s.shard, s.document_count, s.content))
        .collect())
}

/// Which of a folder's fingerprints differ: members, identities.
fn changed(before: &DocumentFolderDigest, after: &DocumentFolderDigest) -> [bool; 2] {
    [
        before.members != after.members,
        before.identities != after.identities,
    ]
}

fn folder(h: &mut ProtoHarness, id: &str) -> TestRes<DocumentFolderDigest> {
    Ok(folders(h)?.remove(id).unwrap_or_default())
}

#[test]
fn a_fingerprint_says_what_kind_of_change_there_was() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-d", "org-d")?.container_id;
    let _ = create_child(&mut h, &root, "org-d", "other-d", "Other", true)?;
    for id in ["note-01", "note-02"] {
        save(&mut h, &root, id, "note")?;
    }
    save(&mut h, "other-d", "note-03", "note")?;
    let other = folder(&mut h, "other-d")?;
    assert_eq!(
        (folder(&mut h, &root)?.document_count, other.document_count),
        (2, 1)
    );

    let row = "WHERE local_id = 'note-01'";
    for statement in [
        "INSERT INTO document_avatar_projection (local_id, slot_id) VALUES ('note-01', 'photo')",
        "INSERT INTO document_attachment_blob_projection \
         (local_id, slot_id, storage_key, byte_length, content_sha256, updated_at) \
       VALUES ('note-01', 'photo', 'key', 7, 'hash', '2026-01-01')",
    ] {
        sql(&h, statement)?;
    }
    let shown = [
        format!("UPDATE document_projection SET title = 'Renamed' {row}"),
        format!("UPDATE document_projection SET updated_at = '2030-01-01T00:00:00.000Z' {row}"),
        format!("UPDATE document_projection SET icon = 'pack:star' {row}"),
        format!("UPDATE document_projection SET document_kind = 'contact' {row}"),
        format!("UPDATE documents SET effective_access_level = 'read' {row}"),
        format!("UPDATE documents SET access_state_hash = 'other' {row}"),
        // Compaction removes old history, and with it the creation time.
        format!("UPDATE document_history_updates SET created_at = '2020-01-01' {row}"),
        format!("UPDATE document_attachment_blob_projection SET blob_id = 'blob' {row}"),
        // A placeholder: its content has not arrived.
        format!("UPDATE documents SET snapshot_end_version = '' {row}"),
    ];
    for statement in shown {
        let before = (folder(&mut h, &root)?, shards(&mut h, Some(&root), None)?);
        sql(&h, &statement)?;
        let after = (folder(&mut h, &root)?, shards(&mut h, Some(&root), None)?);
        assert_eq!(changed(&before.0, &after.0), [false; 2], "{statement}");
        assert_ne!(before.1, after.1, "{statement}");
        assert_eq!(after.1, shards(&mut h, Some(&root), None)?);
    }

    let before = folder(&mut h, &root)?;
    sql(
        &h,
        &format!("UPDATE document_projection SET document_id = 'bound' {row}"),
    )?;
    let bound = folder(&mut h, &root)?;
    assert_eq!(changed(&before, &bound), [false, true]);
    assert_eq!(changed(&bound, &folder(&mut h, &root)?), [false; 2]);

    sql(&h, &format!("DELETE FROM document_projection {row}"))?;
    let after = folder(&mut h, &root)?;
    assert_eq!(changed(&bound, &after), [true, true]);
    assert_eq!(after.document_count, 1);
    // None of it touched the folder next to it.
    assert_eq!(changed(&other, &folder(&mut h, "other-d")?), [false; 2]);
    Ok(())
}

#[test]
fn a_linked_document_counts_in_each_folder_that_holds_it() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-d", "org-d")?.container_id;
    let _ = create_child(&mut h, &root, "org-d", "other-d", "Other", true)?;
    save(&mut h, &root, "note-01", "note")?;
    save(
        &mut h,
        &root,
        "hidden-kind",
        ORGANIZATION_PROFILE_DOCUMENT_KIND,
    )?;
    assert_eq!(folders(&mut h)?.keys().collect::<Vec<_>>(), [&root]);
    assert_eq!(folder(&mut h, &root)?.document_count, 1);

    let before = folder(&mut h, &root)?;
    replace_document_container_links(
        &mut HostStoragePort::new(&h.host),
        "remote-note-01",
        &[&root, "other-d"],
        "2026-12-19T00:00:00.000Z",
    )?;
    assert_eq!(folder(&mut h, "other-d")?.document_count, 1);
    assert_eq!(changed(&before, &folder(&mut h, &root)?), [false; 2]);
    assert_eq!(shards(&mut h, Some("other-d"), None)?.len(), 1);

    // It moves to the other folder and stays linked here: nothing left or came,
    // but its own place is another one.
    save(&mut h, &root, "note-02", "note")?;
    let before = folder(&mut h, &root)?;
    let move_to = |id: &str| {
        format!("UPDATE document_projection SET container_id = '{id}' WHERE local_id = 'note-01'")
    };
    sql(&h, &move_to("other-d"))?;
    assert_eq!(changed(&before, &folder(&mut h, &root)?), [false, true]);
    sql(&h, &move_to(&root))?;
    assert_eq!(changed(&before, &folder(&mut h, &root)?), [false; 2]);
    sql(
        &h,
        "DELETE FROM document_projection WHERE local_id = 'note-02'",
    )?;

    // A link names the document by either ID, and both at once count once.
    sql(
        &h,
        "INSERT INTO document_container_projection (document_id, container_id, updated_at) \
         VALUES ('note-01', 'other-d', ''), ('unknown', 'other-d', '')",
    )?;
    assert_eq!(folder(&mut h, "other-d")?.document_count, 1);
    for place in ["NULL", "''"] {
        // A link alone places a document too.
        sql(
            &h,
            &format!(
                "UPDATE document_projection SET container_id = {place} WHERE local_id = 'note-01'"
            ),
        )?;
        let linked = folders(&mut h)?;
        assert_eq!(linked.keys().collect::<Vec<_>>(), ["other-d", &root]);
        assert!(linked.values().all(|f| f.document_count == 1));
        for id in ["other-d", &root] {
            assert_eq!(shards(&mut h, Some(id), None)?.len(), 1);
        }
    }

    // Without a place or a link it is still counted, under no container.
    sql(&h, "DELETE FROM document_container_projection")?;
    let unplaced = folders(&mut h)?;
    assert_eq!(unplaced.len(), 1);
    assert_eq!(unplaced.get("").map(|f| f.document_count), Some(1));
    Ok(())
}

#[test]
fn two_rows_of_one_document_count_wherever_either_is() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-d", "org-d")?.container_id;
    let _ = create_child(&mut h, &root, "org-d", "other-d", "Other", true)?;
    save(&mut h, &root, "note-01", "note")?;
    save(&mut h, "other-d", "alias-02", "note")?;
    // An alias of the first one, with a place of its own.
    sql(
        &h,
        "UPDATE document_projection SET document_id = 'remote-note-01' WHERE local_id = 'alias-02'",
    )?;
    replace_document_container_links(
        &mut HostStoragePort::new(&h.host),
        "remote-note-01",
        &[&root, "other-d"],
        "2026-12-19T00:00:00.000Z",
    )?;
    for id in [root.as_str(), "other-d"] {
        assert_eq!(folder(&mut h, id)?.document_count, 2, "{id}");
        let listed = shards(&mut h, Some(id), None)?;
        assert_eq!(listed.iter().map(|(_, count, _)| count).sum::<u64>(), 2);
    }
    Ok(())
}

#[test]
fn a_change_is_read_back_from_its_own_shard() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-d", "org-d")?.container_id;
    for n in 0..12 {
        save(&mut h, &root, &format!("note-{n:02}"), "note")?;
    }
    save(&mut h, &root, "second-in-03", "note")?;
    save(&mut h, &root, "contact-40", "contact")?;

    let notes = shards(&mut h, None, Some("note"))?;
    assert_eq!(notes.len(), 12);
    assert_eq!(notes.iter().map(|(_, count, _)| count).sum::<u64>(), 13);
    assert_eq!(shards(&mut h, Some(&root), None)?.len(), 13);

    sql(
        &h,
        "UPDATE document_projection SET title = 'Renamed' WHERE local_id = 'note-03'",
    )?;
    let after = shards(&mut h, None, Some("note"))?;
    let stale: Vec<String> = notes
        .iter()
        .zip(&after)
        .filter(|(old, new)| old != new)
        .map(|(_, new)| new.0.clone())
        .collect();
    assert_eq!(stale, ["03"]);

    let mut request = ListAllDocumentsRequest {
        document_kind: Some("note".to_owned()),
        shards: Some(StringListFilter { values: stale }),
        ..Default::default()
    };
    let rows: ListAllDocumentsResponse = h.call(LIST, &request)?;
    // With the same fingerprint, so that a caller can compare it next time.
    let with_rows: Vec<_> = rows
        .shards
        .iter()
        .map(|s| (s.shard.clone(), s.document_count, s.content.clone()))
        .collect();
    let expected: Vec<_> = after.into_iter().filter(|s| s.0 == "03").collect();
    assert_eq!(with_rows, expected);
    let mut read: Vec<_> = rows
        .documents
        .iter()
        .map(|d| (d.local_id.as_str(), d.title.as_str()))
        .collect();
    read.sort_unstable();
    assert_eq!(
        read,
        [("note-03", "Renamed"), ("second-in-03", "second-in-03")]
    );

    // A page says that it is not the whole list.
    request.limit = Some(1);
    let page: ListAllDocumentsResponse = h.call(LIST, &request)?;
    assert_eq!((page.documents.len(), page.total_count), (1, 2));
    // No shards asks for nothing, not for everything.
    request.shards = Some(StringListFilter::default());
    let none: ListAllDocumentsResponse = h.call(LIST, &request)?;
    assert_eq!(none.total_count, 0);
    Ok(())
}

#[test]
fn file_thumbnail_attachment_changes_update_document_shard_digests() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-d", "org-d")?.container_id;
    save(&mut h, &root, "photo-01", "image")?;
    save(&mut h, &root, "report-02", "pdf")?;

    let mut previous = shards(&mut h, Some(&root), None)?;
    for (id, key, mime) in [
        ("photo-01", "img-key-1", "image/jpeg"),
        ("report-02", "pdf-key-1", "application/pdf"),
    ] {
        sql(
            &h,
            &format!(
                "INSERT INTO document_attachment_blob_projection \
                 (local_id, slot_id, storage_key, mime_type, byte_length, content_sha256, updated_at) \
                 VALUES ('{id}', 'file-1', '{key}', '{mime}', 1200, 'h1', '2026-01-01')"
            ),
        )?;
        let next = shards(&mut h, Some(&root), None)?;
        assert_ne!(previous, next, "{id}");
        previous = next;
    }
    Ok(())
}
