//! Regression tests proving `finish_adopted_seed_reconcile` and
//! `replace_damaged_name` resolve org-scoped `PeerClaim` signers (from
//! `exec.signers_for_org(Some(org_id))` and `held`) instead of dropping them
//! via `effective_signers_for_org(deps.exec, None)`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use loro::LoroDoc;
use serde_json::json;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, list_document_verified_attribution,
};
use tearleads_client::repos::documents::upsert_document;
use tearleads_core::keying::document::peer_claim::derive_peer_claim_peer_id;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::{create_document_with_peer_id, empty_version_vector, encode_version_vector};
use crate::editing::{CONTAINER_METADATA_APP_KIND, CreditedHistoryUpdate, DOCUMENTS_APP_KIND};
use crate::sync::SyncError;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::documents::peer_claim::{PeerClaimSigner, ensure_peer_claim_in_doc};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc_fixtures::{
    WRITTEN_AT, adopt_seed, after_reading, empty_db, first_projection, held_document, lane_in,
    with_step_deps,
};
use crate::test_support::{TestRng, peer_claim_signer};

const ORG_ID: &str = "org-scoped-1";

fn make_org_scoped_peer_claim_signer(
    exec: &mut DefaultSyncLaneExecutor,
    user_id: &str,
    seed_byte: u8,
) -> PeerClaimSigner {
    let signer = peer_claim_signer(
        seed_byte,
        user_id,
        "11111111-1111-4111-8111-111111111111",
        &"a".repeat(64),
    );
    exec.register_org_trusted_signer_key(
        ORG_ID,
        WriterKeyIdentity::new(user_id, &signer.device_id, &signer.key_fingerprint),
        signer.public_key.clone(),
    )
    .unwrap();
    signer
}

fn signed_remote_doc_with_claim(
    doc_id: &str,
    signer: &PeerClaimSigner,
    mutate: impl FnOnce(&LoroDoc),
) -> (LoroDoc, u64, CreditedHistoryUpdate) {
    let salt = "org-claim-salt";
    let peer = derive_peer_claim_peer_id(&signer.public_key, doc_id, salt).unwrap();
    let doc = create_document_with_peer_id(peer).unwrap();
    let mut rng = TestRng(55);
    assert!(
        ensure_peer_claim_in_doc(&doc, &mut rng, peer, doc_id, salt, signer, WRITTEN_AT).unwrap()
    );
    mutate(&doc);
    doc.commit();
    let end_vv = encode_version_vector(&doc);
    let credited = CreditedHistoryUpdate {
        update_id: "upd-org-1".to_owned(),
        partial_start_version_vector: empty_version_vector(),
        partial_end_version_vector: end_vv,
        writer_user_id: signer.user_id.clone(),
        writer_device_id: signer.device_id.clone(),
        writer_key_fingerprint: signer.key_fingerprint.clone(),
        signed_at: WRITTEN_AT.to_owned(),
        created_at: WRITTEN_AT.to_owned(),
    };
    (doc, peer, credited)
}

/// What `peer` wrote in the document counts as written by `user_id`, whom only the
/// organization knows.
fn assert_authored(
    db: &mut NativeSqliteConnection,
    app_kind: &str,
    local_id: &str,
    (peer, user_id): (u64, &str),
) {
    let spans = list_document_verified_attribution(db, app_kind, local_id).unwrap();
    let span = spans
        .iter()
        .find(|span| span.peer_id == peer.to_string())
        .expect("the span must be stored");
    assert_eq!(span.authority_kind, AttributionAuthorityKind::Authored);
    assert_eq!(span.author_user_id, user_id);
}

#[test]
fn adopted_seed_reconcile_resolves_org_scoped_peer_claim_author() {
    let (mut db, mut exec) = (empty_db(), lane_in(ORG_ID, DOCUMENTS_APP_KIND));
    let org_signer = make_org_scoped_peer_claim_signer(&mut exec, "u-org-seed", 0x51);

    // Local adopted seed checkpoint with matching seedTag and different peer.
    let local_doc = create_document_with_peer_id(901).unwrap();
    crate::crdt::document_shape::write_seed_tag(&local_doc, "seed-tag-org").unwrap();
    local_doc.get_text("text").insert(0, "Local seed").unwrap();
    local_doc.commit();
    let names = ("loc-seed-org", "doc-seed-org");
    adopt_seed(&mut db, DOCUMENTS_APP_KIND, names, &local_doc);

    let (remote_doc, peer, credited) =
        signed_remote_doc_with_claim("doc-seed-org", &org_signer, |doc| {
            crate::crdt::document_shape::write_seed_tag(doc, "seed-tag-org").unwrap();
            doc.get_text("text").insert(0, "Remote seed").unwrap();
        });
    let (mut machine, mut sub) = after_reading(
        DOCUMENTS_APP_KIND,
        names,
        first_projection(ORG_ID, "doc-seed-org"),
        |verify| {
            verify.signed = remote_doc;
            verify.credited = vec![credited];
        },
    );

    let _ = with_step_deps(&mut exec, &mut db, |deps| {
        machine.finish_adopted_seed_reconcile(deps, &mut sub, "seed-tag-org")
    })
    .unwrap();

    assert_authored(
        &mut db,
        DOCUMENTS_APP_KIND,
        "loc-seed-org",
        (peer, "u-org-seed"),
    );
}

#[test]
fn replace_damaged_name_resolves_org_scoped_peer_claim_author() {
    let (mut db, mut exec) = (empty_db(), lane_in(ORG_ID, CONTAINER_METADATA_APP_KIND));
    let org_signer = make_org_scoped_peer_claim_signer(&mut exec, "u-org-folder", 0x52);

    let folder_id = "folder-dmg-1";
    let meta_doc_id = "meta-doc-dmg-1";
    upsert_container(
        &mut db,
        &ContainerRecord {
            parent_id: Some("root-1".to_owned()),
            metadata_document_id: Some(meta_doc_id.to_owned()),
            display_name: Some("Old Name".to_owned()),
            server_created_at: Some(WRITTEN_AT.to_owned()),
            server_updated_at: Some(WRITTEN_AT.to_owned()),
            ..ContainerRecord::new(folder_id, ORG_ID, "admin", WRITTEN_AT)
        },
    )
    .unwrap();
    let row = held_document(CONTAINER_METADATA_APP_KIND, folder_id, meta_doc_id);
    let _ = upsert_document(&mut db, &row).unwrap();

    let (remote_doc, peer, credited) =
        signed_remote_doc_with_claim(meta_doc_id, &org_signer, |doc| {
            doc.get_map("container")
                .insert("name", "Repaired Folder")
                .unwrap();
        });
    let mut proj = first_projection(ORG_ID, meta_doc_id);
    proj["authorizingContainerPaths"] = json!([{
        "path": [{
            "state": { "containerId": folder_id, "metadataDocumentId": meta_doc_id },
        }],
    }]);
    let (mut machine, mut sub) = after_reading(
        CONTAINER_METADATA_APP_KIND,
        (folder_id, meta_doc_id),
        proj,
        |verify| {
            verify.signed = remote_doc;
            verify.credited = vec![credited];
        },
    );

    let _ = with_step_deps(&mut exec, &mut db, |deps| {
        machine.replace_damaged_name(deps, &mut sub, SyncError::protocol("damaged"))
    })
    .unwrap();

    assert_authored(
        &mut db,
        CONTAINER_METADATA_APP_KIND,
        folder_id,
        (peer, "u-org-folder"),
    );
}
