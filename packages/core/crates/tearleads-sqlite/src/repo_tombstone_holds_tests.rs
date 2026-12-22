//! A folder that a listing has hidden a document in is never the first to show it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::container_hierarchy::repoint_unlinked_doc_primary;
use tearleads_client::repos::containers::delete_containers_cascade;
use tearleads_client::repos::documents::{
    ContactProjectionRecord, DocumentProjectionRecord, get_contact_projection,
    get_document_projection, replace_document_container_links,
    update_document_projection_container, upsert_contact_projection, upsert_document_projection,
};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, list_shown_document_container_links, save_tombstone_hold,
};

use crate::NativeSqliteConnection;
use crate::repo_containers_tests::open_migrated_db;

const NOW: &str = "2026-01-02";
const DOC: &str = "doc-1";
/// The first of the folders, in which the document is hidden.
const HIDDEN: &str = "c-1";

/// Stores the document and the contact in it as shown first in `folder`.
fn show(conn: &mut NativeSqliteConnection, local_id: &str, folder: &str) {
    let summary = DocumentProjectionRecord {
        local_id: local_id.to_owned(),
        document_id: Some(DOC.to_owned()),
        container_id: Some(folder.to_owned()),
        organization_id: None,
        document_kind: "contact".to_owned(),
        icon: None,
        title: String::new(),
        updated_at: NOW.to_owned(),
    };
    upsert_document_projection(conn, &summary, "", None).unwrap();
    let contact = ContactProjectionRecord {
        local_id: local_id.to_owned(),
        document_id: Some(DOC.to_owned()),
        container_id: Some(folder.to_owned()),
        first_name: String::new(),
        last_name: String::new(),
        nickname: String::new(),
        birthday: String::new(),
        user_id: None,
        encapsulation_public_key: None,
        is_self: false,
        updated_at: NOW.to_owned(),
    };
    upsert_contact_projection(conn, &contact).unwrap();
}

/// Links the document to `folders`, and stores that a listing says that it is not in
/// [`HIDDEN`], or that it is there if there is no `tombstone`.
fn hidden_in_one(folders: &[&str], tombstone: &str) -> NativeSqliteConnection {
    let mut conn = open_migrated_db();
    replace_document_container_links(&mut conn, DOC, folders, NOW).unwrap();
    let hold = ContainerDocumentTombstoneHold {
        document_id: DOC.to_owned(),
        container_id: HIDDEN.to_owned(),
        tombstoned_at: tombstone.to_owned(),
        attempts: 0,
        hidden: true,
        updated_at: NOW.to_owned(),
    };
    save_tombstone_hold(&mut conn, &hold).unwrap();
    conn
}

/// The folder that shows the document first, and the one that shows its contact.
fn first_folders(conn: &mut NativeSqliteConnection, local_id: &str) -> [Option<String>; 2] {
    let summary = get_document_projection(conn, local_id).unwrap().unwrap();
    let contact = get_contact_projection(conn, local_id).unwrap().unwrap();
    [summary.container_id, contact.container_id]
}

#[test]
fn no_write_shows_a_document_first_where_it_is_hidden() {
    type Write = fn(&mut NativeSqliteConnection, &str);
    let writes: [(&str, Write); 4] = [
        ("page", |conn, id| show(conn, id, HIDDEN)),
        ("head", |conn, id| {
            update_document_projection_container(conn, id, Some(HIDDEN), NOW).unwrap();
        }),
        ("unlink", |conn, id| {
            let left = ["c-3".to_owned()].into_iter().collect();
            repoint_unlinked_doc_primary(conn, id, &left, HIDDEN, NOW).unwrap();
        }),
        ("deleted folder", |conn, _| {
            delete_containers_cascade(conn, &["c-3"]).unwrap();
        }),
    ];
    for (what, write) in writes {
        for local_id in [DOC, "local-1"] {
            let mut conn = hidden_in_one(&[HIDDEN, "c-2", "c-3"], NOW);
            show(&mut conn, local_id, "c-3");
            write(&mut conn, local_id);
            let shown = first_folders(&mut conn, local_id);
            assert_eq!(
                shown,
                [(); 2].map(|()| Some("c-2".to_owned())),
                "{what}, {local_id}"
            );
        }
    }
}

#[test]
fn a_document_that_every_folder_hides_has_no_first_folder() {
    let mut conn = hidden_in_one(&[HIDDEN], NOW);
    show(&mut conn, DOC, HIDDEN);
    assert_eq!(first_folders(&mut conn, DOC), [None, None]);
}

/// A claim is there for a document without a link, and waits for its head. Without it,
/// the other folder would come first.
#[test]
fn a_claim_hides_no_folder() {
    let mut conn = hidden_in_one(&["c-0", HIDDEN], "");
    show(&mut conn, DOC, HIDDEN);
    let shown = first_folders(&mut conn, DOC);
    assert_eq!(shown, [(); 2].map(|()| Some(HIDDEN.to_owned())));
    let folders = list_shown_document_container_links(&mut conn, DOC).unwrap();
    assert_eq!(folders, ["c-0", HIDDEN]);
}
