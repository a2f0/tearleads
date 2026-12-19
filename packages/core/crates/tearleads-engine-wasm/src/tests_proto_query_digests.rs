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

use crate::host_bridge::HostStoragePort;
use crate::tests_proto_containers::{TestRes, boot_root, create_child};
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_proto_documents::doc_rpc;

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

/// Which of a folder's fingerprints differ: members, identities, content.
fn changed(before: &DocumentFolderDigest, after: &DocumentFolderDigest) -> [bool; 3] {
    [
        before.members != after.members,
        before.identities != after.identities,
        before.content != after.content,
    ]
}

fn folder(h: &mut ProtoHarness, id: &str) -> TestRes<DocumentFolderDigest> {
    Ok(folders(h)?.remove(id).unwrap_or_default())
}

#[test]
fn a_folder_fingerprint_says_what_kind_of_change_there_was() -> TestRes<()> {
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
        let before = folder(&mut h, &root)?;
        sql(&h, &statement)?;
        let after = folder(&mut h, &root)?;
        assert_eq!(
            changed(&before, &after),
            [false, false, true],
            "{statement}"
        );
    }

    let before = folder(&mut h, &root)?;
    sql(
        &h,
        &format!("UPDATE document_projection SET document_id = 'bound' {row}"),
    )?;
    let bound = folder(&mut h, &root)?;
    assert_eq!(changed(&before, &bound), [false, true, true]);
    assert_eq!(changed(&bound, &folder(&mut h, &root)?), [false; 3]);

    sql(&h, &format!("DELETE FROM document_projection {row}"))?;
    let after = folder(&mut h, &root)?;
    assert_eq!(changed(&bound, &after), [true, true, true]);
    assert_eq!(after.document_count, 1);
    // None of it touched the folder next to it.
    assert_eq!(changed(&other, &folder(&mut h, "other-d")?), [false; 3]);
    Ok(())
}

#[test]
fn a_folder_fingerprint_follows_what_waits_to_sync() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-d", "org-d")?.container_id;
    let _ = create_child(&mut h, &root, "org-d", "other-d", "Other", true)?;
    save(&mut h, &root, "note-01", "note")?;
    save(&mut h, "other-d", "note-02", "note")?;
    let other = folder(&mut h, "other-d")?;
    let now = "'2026-12-19T00:00:00.000Z'";
    let steps = [
        "UPDATE document_history_updates SET update_id = NULL WHERE local_id = 'note-01'"
            .to_owned(),
        format!(
            "INSERT INTO document_pending_attachments \
               (local_id, slot_id, name, byte_length, storage_key, content_sha256, created_at) \
             VALUES ('note-01', 'slot', 'photo.png', 7, 'key', 'hash', {now})"
        ),
        "UPDATE document_pending_attachments SET byte_length = 8".to_owned(),
        "DELETE FROM document_pending_attachments".to_owned(),
        format!(
            "INSERT INTO local_intents \
               (id, lane, intent_type, subject_id, target_container_id, sync_status, created_at, updated_at) \
             VALUES ('i', 'document', 'document.move', 'remote-note-01', 'other-d', 'pending', {now}, {now})"
        ),
        "UPDATE local_intents SET sync_status = 'blocked', last_error = 'refused'".to_owned(),
        "UPDATE local_intents SET sync_status = 'synced'".to_owned(),
        "UPDATE documents SET sync_failure_code = 'too_large' WHERE local_id = 'note-01'"
            .to_owned(),
    ];
    for statement in steps {
        let before = folder(&mut h, &root)?;
        sql(&h, &statement)?;
        let after = folder(&mut h, &root)?;
        assert_ne!(before.sync, after.sync, "{statement}");
        assert_eq!(changed(&before, &after), [false; 3], "{statement}");
    }
    assert_eq!(other.sync, folder(&mut h, "other-d")?.sync);
    Ok(())
}

#[test]
fn the_containers_themselves_have_one_fingerprint() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-d", "org-d")?.container_id;
    let _ = create_child(&mut h, &root, "org-d", "other-d", "Other", true)?;
    save(&mut h, "other-d", "note-01", "note")?;
    let read = |h: &mut ProtoHarness| -> TestRes<DigestDocumentFoldersResponse> {
        h.call(FOLDERS, &DigestDocumentFoldersRequest::default())
    };
    let queued = |id: &str| {
        format!(
            "INSERT INTO document_history_updates \
               (id, app_kind, local_id, update_data, origin, created_at, update_id) \
             VALUES ('{id}', 'container-metadata', 'other-d', '', 'local', '2026-12-19', '{id}')"
        )
    };
    let steps = [
        "UPDATE containers SET server_updated_at = '2030-01-01' WHERE id = 'other-d'".to_owned(),
        queued("first"),
        // The folder was pending already, and stays so.
        queued("second"),
        "INSERT INTO local_intents \
           (id, lane, intent_type, subject_id, target_container_id, sync_status, created_at, updated_at) \
         VALUES ('i', 'container', 'container.move', 'other-d', 'root-d', 'pending', '2026', '2026')"
            .to_owned(),
        "UPDATE local_intents SET last_error = 'refused' WHERE id = 'i'".to_owned(),
        "DELETE FROM document_history_updates WHERE id = 'first'".to_owned(),
    ];
    for statement in steps {
        let before = read(&mut h)?;
        sql(&h, &statement)?;
        let after = read(&mut h)?;
        assert_ne!(
            before.container_digest, after.container_digest,
            "{statement}"
        );
        assert_eq!(before.folders, after.folders, "{statement}");
        assert_eq!(after, read(&mut h)?);
    }
    // A waiting document is not a waiting container.
    let before = read(&mut h)?;
    save(&mut h, "other-d", "note-02", "note")?;
    assert_eq!(before.container_digest, read(&mut h)?.container_digest);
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
    assert_eq!(changed(&before, &folder(&mut h, &root)?), [false; 3]);
    assert_eq!(shards(&mut h, Some("other-d"), None)?.len(), 1);

    // Without a place or a link it is still counted, under no container.
    sql(&h, "DELETE FROM document_container_projection")?;
    sql(
        &h,
        "UPDATE document_projection SET container_id = NULL WHERE local_id = 'note-01'",
    )?;
    let unplaced = folders(&mut h)?;
    assert_eq!(unplaced.len(), 1);
    assert_eq!(unplaced.get("").map(|f| f.document_count), Some(1));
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
