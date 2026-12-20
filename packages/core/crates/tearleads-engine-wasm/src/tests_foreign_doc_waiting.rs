//! Work that waits for a note does not act on a stranger's document, and does not keep the
//! note tied to it. A pass that fails still lets the page learn of its incident.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::get_document_projection;
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};

use super::bound::{
    ARCHIVE_ID, LOCAL_ID, TEXT, assert_syncs, bind_note, forget_unsent_text, incidents,
    move_note_to_archive, private_document, root_and_archive, stage_attachment, stranger,
};
use super::listing::{Server, already_exists};
use super::*;
use crate::host_bridge::HostRng;
use crate::session_state::WasmEngineState;
use crate::tests_child_projection_fixtures::{build_container_fixture_impl, projection_batch};
use crate::tests_live_sync_fixtures::{ContainerFixture, build_doc_projection_for_container};
use crate::tests_query_ops::{exec_sql, slice_rev};

/// Ties the note to `doc_id` with an attachment to upload: no text and no other work waits.
fn let_only_the_attachment_wait(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    doc_id: &str,
) {
    seed_local_doc(host, state, LOCAL_ID, TEXT);
    forget_unsent_text(host);
    for table in ["documents", "document_projection"] {
        let sql = format!(r#"UPDATE "{table}" SET document_id = ?1 WHERE local_id = ?2"#);
        let bindings = [doc_id, LOCAL_ID].map(|id| SqlValue::Text(id.to_owned()));
        let bindings = bindings.to_vec();
        let tied = HostStoragePort::new(host).exec(&SqlQuery { sql, bindings });
        assert_eq!(tied.unwrap().rows_affected, 1);
    }
    stage_attachment(host, LOCAL_ID);
    let key = encode_canonical_base64(&[0x5C_u8; 32]);
    let key = json!({ "blobKeyBase64": key, "blobNamespace": "waiting" });
    let _ = call_ok(host, state, "installBlobKey", &key);
    let request = json!({ "localId": LOCAL_ID, "documentId": doc_id });
    let _ = call_ok(host, state, "syncRequestAttachmentSync", &request);
}

#[test]
fn a_waiting_move_frees_its_note_and_leaves_the_strangers_document_alone() {
    let (host, mut state, actor, foreign) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    let since = json!("2026-04-07T00:00:00.000Z");
    move_note_to_archive(&host, &mut state, &doc_id, &since);
    let mut rng = HostRng::new(&host);
    let ([root, _], folders) = root_and_archive(&mut rng, &actor, &foreign);
    let theirs = build_doc_projection_for_container(
        &mut rng, ORG_ID, ROOT_ID, &root, None, &doc_id, &foreign,
    );
    let mut server = Server::new(&doc_id, folders, theirs.projection);
    server.serve(&host, &mut state);

    let changes = |url: &&String| url.ends_with("/link") || url.ends_with("/unlink");
    assert_eq!(server.urls.iter().find(changes), None, "{:?}", server.urls);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    assert_parked_foreign_doc(&host, LOCAL_ID);
    assert_eq!(incidents(&host).len(), 1);
    let shown = get_document_projection(&mut HostStoragePort::new(&host), LOCAL_ID).unwrap();
    assert_eq!(shown.unwrap().container_id.as_deref(), Some(ARCHIVE_ID));
}

#[test]
fn a_waiting_attachment_frees_its_note_whether_the_strangers_folder_opens_or_not() {
    for opens in [true, false] {
        let (host, mut state, actor, _) = setup_foreign_collision_engine();
        let doc_id = derive_stable_document_id(LOCAL_ID);
        let_only_the_attachment_wait(&host, &mut state, &doc_id);

        let owner = if opens { actor } else { stranger() };
        let (folder, document) = private_document(&host, &owner, &doc_id, &stranger());
        let mut server = Server::new(&doc_id, vec![folder], document);
        let seen = slice_rev(&host, &mut state, "system-monitor");
        server.serve(&host, &mut state);
        assert_parked_foreign_doc(&host, LOCAL_ID);
        assert!(!server.urls.iter().any(|url| url.contains("/blobs")));
        assert_eq!(incidents(&host).len(), 1, "opens: {opens}");
        assert!(slice_rev(&host, &mut state, "system-monitor") > seen);
    }
}

/// The archive in `root`, whose key is still wrapped to the key that the root had before.
fn outdated_archive(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    root: &ContainerFixture,
    owner: &LiveActor,
    reader: &LiveActor,
) -> ContainerFixture {
    let former_key = [0x4E_u8; 32];
    let pair = derive_container_kek_wrapping_key_pair(ROOT_ID, &former_key).unwrap();
    let former_root = ContainerFixture {
        manifest_hash: root.manifest_hash.clone(),
        key_epoch_id: compute_container_kek_material_id(ROOT_ID, 1, &former_key).unwrap(),
        key_pk_b64: encode_canonical_base64(&pair.public_key),
        bundle: root.bundle.clone(),
        proj_wire: root.proj_wire.clone(),
        signers: root.signers.clone(),
    };
    let parent = Some((ROOT_ID, &former_root));
    build_container_fixture_impl(rng, ORG_ID, ARCHIVE_ID, parent, None, owner, Some(reader))
}

/// So far only a pass with text to send renews a key. Once a pass with an attachment does
/// too, take `leave_foreign_document` out of `step_attach.rs` once: the last case must then
/// fail over a `/rekey`. Add `(false, true)` as well, where the key is renewed.
#[test]
fn a_strangers_document_renews_no_outdated_folder_key() {
    for (is_theirs, is_attachment) in [(false, false), (true, false), (true, true)] {
        let (host, mut state, actor, foreign) = setup_foreign_collision_engine();
        let doc_id = derive_stable_document_id(LOCAL_ID);
        if is_attachment {
            let_only_the_attachment_wait(&host, &mut state, &doc_id);
        } else {
            bind_note(&host, &mut state, LOCAL_ID, &doc_id);
        }
        let creator = if is_theirs { &foreign } else { &actor };
        let mut rng = HostRng::new(&host);
        let root = build_container_fixture_impl(
            &mut rng,
            ORG_ID,
            ROOT_ID,
            None,
            None,
            &actor,
            Some(creator),
        );
        let archive = outdated_archive(&mut rng, &root, &actor, creator);
        let document = build_doc_projection_for_container(
            &mut rng,
            ORG_ID,
            ARCHIVE_ID,
            &archive,
            Some(&root),
            &doc_id,
            creator,
        );
        let folders = vec![
            (ROOT_ID.to_owned(), projection_batch(ORG_ID, &[&root])),
            (
                ARCHIVE_ID.to_owned(),
                projection_batch(ORG_ID, &[&root, &archive]),
            ),
        ];
        let mut server = Server::new(&doc_id, folders, document.projection);
        server.serve(&host, &mut state);

        // The user may renew the key, and does so for a note of their own.
        let renews = server.urls.iter().any(|url| url.ends_with("/rekey"));
        assert_eq!(renews, !is_theirs, "{is_attachment} {:?}", server.urls);
        assert_eq!(server.read_sent(), Vec::<String>::new());
        if is_theirs {
            let is_read = |url: &String| url.ends_with("/query");
            assert!(server.urls.iter().all(is_read), "{:?}", server.urls);
            assert_parked_foreign_doc(&host, LOCAL_ID);
        }
    }
}

#[test]
fn a_note_is_not_freed_without_the_incident_that_explains_it() {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    bind_note(&host, &mut state, LOCAL_ID, &doc_id);
    let no_ledger = r#"ALTER TABLE "security_incidents" RENAME TO "no_ledger""#;
    exec_sql(&host, no_ledger, vec![]);
    let (folder, document) = private_document(&host, &actor, &doc_id, &stranger());
    let mut server = Server::new(&doc_id, vec![folder], document);
    server.serve(&host, &mut state);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    let note = get_document(&mut HostStoragePort::new(&host), "documents", LOCAL_ID).unwrap();
    assert_eq!(note.unwrap().document_id, Some(doc_id));
}

#[test]
fn a_pass_that_fails_lets_the_page_learn_of_its_incident() {
    let first = derive_stable_document_id(LOCAL_ID);
    for is_create in [false, true] {
        let (host, mut state, actor, _) = setup_foreign_collision_engine();
        bind_note(&host, &mut state, LOCAL_ID, &first);
        let (folder, document) = private_document(&host, &actor, &first, &actor);
        let mut server = Server::new(&first, vec![folder], document);
        server.serve(&host, &mut state);
        assert_syncs(&host, &server, LOCAL_ID);

        // For the next document the server shows another first state of the same folder.
        let local_id = "00000000-0000-4000-8000-0000000000f8";
        let doc_id = derive_stable_document_id(local_id);
        if is_create {
            seed_local_doc(&host, &mut state, local_id, TEXT);
        } else {
            bind_note(&host, &mut state, local_id, &doc_id);
        }
        let (_, document) = private_document(&host, &actor, &doc_id, &actor);
        let mut server = Server::new(&doc_id, server.folders, document);
        server.create_status = already_exists();
        let seen = slice_rev(&host, &mut state, "system-monitor");
        server.serve(&host, &mut state);
        let stored = incidents(&host);
        assert!(!stored.is_empty(), "create: {is_create} {:?}", server.urls);
        assert!(
            stored
                .iter()
                .all(|incident| incident.code == "equivocation")
        );
        let told = slice_rev(&host, &mut state, "system-monitor");
        assert!(told > seen, "create: {is_create} {:?}", server.urls);
    }
}
