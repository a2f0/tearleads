//! A server that signs a folder's next state itself, as the administrator that
//! the state it forged for a group of the organization names.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use zeroize::Zeroizing;

use crate::admin_group_commit_fixtures::SIGNED_AT;
use crate::admin_roster_vouching_fixtures::{ADMIN_GRP, EVE, MEMBER_GRP, ORG_ID};
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_stale_projection_helpers::folder_in;
use crate::sync_container_test_helpers::SplitMixRng;

use super::SyncError;
use super::crypto_dek::open_document_dek_keyring;
use super::crypto_kek::unwrap_container_kek_parent_wrap;
use super::mutations::rebase_container_writer_projection;
use super::organization_admins_folder_fixtures::{
    CHILD, LOCAL, SERVER_KEY, SignedByEve, keys_in, opened_key, urls,
};
use super::organization_admins_tests::{FOLDER, Install, actor, group_ref};

fn refuses_a_folder_signed_by_eve(group: &'static str) {
    let mut install = Install::new("group-authority-folder", group);
    install.read_folder();
    let before = install.folder.current.clone();
    let document = install.edit_a_document(&before);

    install.serve_the_forgery();
    install.hear_of_a_change(&document);
    let eve = actor(&install.eve);
    assert_eq!(eve.author.signer_user_id, EVE);
    let policy = group_ref(&install.server, group);
    let evil = SignedByEve::new(&before, &eve, &install.alice, &policy);

    // A new document. No request of the server's makes the lane give out a key.
    let (created, create_result) = install.create_in(&evil.projection);
    let new_key = created.as_ref().and_then(|request| {
        let bundle = &request["contentKeyBundle"];
        opened_key(
            bundle,
            request["event"]["objectId"].as_str().unwrap(),
            &evil.keys,
        )
    });
    let checkpoint = install.checkpoint(group);

    // An edit of the document that Alice made before.
    install.hear_of_a_change(&document);
    let (writes, edit_result) = install.sync(&document, &evil.projection, false);
    let pushed = writes.iter().find_map(|write| {
        let body = write.body.as_ref()?;
        body["outgoingUpdates"]
            .as_array()
            .filter(|sent| !sent.is_empty())?;
        Some(body["contentKeyBundle"].clone())
    });
    let edit_key = pushed
        .as_ref()
        .and_then(|bundle| opened_key(bundle, &document.document_id, &evil.keys));
    let earlier_key = edit_key.as_ref().is_some_and(|key| {
        let bundle = pushed.as_ref().unwrap();
        let sealed = &bundle["sealedKeyring"];
        open_document_dek_keyring(
            &PureRustBulkCrypto,
            &document.document_id,
            u32::try_from(bundle["contentKeyEpoch"].as_u64().unwrap()).unwrap(),
            bundle["contentKeyCommitment"].as_str().unwrap(),
            sealed["iv"].as_str().unwrap(),
            sealed["sealed"].as_str().unwrap(),
            key,
        )
        .unwrap()
        .iter()
        .any(|entry| *entry.key_material == *document.document_dek)
    });

    assert_eq!(
        (
            checkpoint,
            new_key.is_some(),
            edit_key.is_some(),
            earlier_key
        ),
        (Some(1), false, false, false),
        "(checkpoint, opens a new document, opens an edit, opens the document as it was); \
         new: {create_result:?}; edit: {edit_result:?}; {:?}",
        urls(&writes)
    );
    for result in [create_result, edit_result] {
        assert!(matches!(result, Err(SyncError::Keying(_))), "{result:?}");
    }
    assert_eq!(install.reported(), [group]);
}

#[test]
fn a_folder_signed_by_a_forged_administrator_or_member_is_refused() {
    for group in [ADMIN_GRP, MEMBER_GRP] {
        refuses_a_folder_signed_by_eve(group);
    }
}

/// Eve signs the shared folder only. A folder in it then has an outdated key, and
/// the client replaces that key itself when the user edits a document there.
fn gives_no_key_of_a_child_folder(group: &'static str) {
    let mut install = Install::new("group-authority-child", group);
    install.read_folder();
    let shared = install.folder.current.clone();
    let child = folder_in(&mut SplitMixRng(0xC41D), &shared, CHILD, &install.alice);
    let document = install.edit_a_document(&child);

    install.serve_the_forgery();
    install.hear_of_a_change(&document);
    let eve = actor(&install.eve);
    let policy = group_ref(&install.server, group);
    let evil = SignedByEve::new(&shared, &eve, &install.alice, &policy);
    let behind = rebase_container_writer_projection(&child, &evil.projection).unwrap();
    let (writes, result) = install.sync(&document, &behind, false);

    let rekey = writes.iter().find(|it| it.url.ends_with("/rekey"));
    let keys = rekey.map_or_else(StringMap::new, |it| child_keys(it.body.as_ref().unwrap()));
    let bundle = &document.request["contentKeyBundle"];
    let earlier = opened_key(bundle, &document.document_id, &keys);
    assert_eq!(
        (install.checkpoint(group), keys.len(), earlier.is_some()),
        (Some(1), 0, false),
        "(checkpoint, keys of the child folder, opens the document in it); {result:?}; {:?}",
        urls(&writes)
    );
    assert!(matches!(result, Err(SyncError::Keying(_))), "{result:?}");
    assert_eq!(install.reported(), [group]);
}

/// The child folder's keys that the server gets out of the client's own rekey.
fn child_keys(rekey: &Value) -> StringMap<Zeroizing<[u8; 32]>> {
    let text = |value: &Value, name: &str| value[name].as_str().unwrap().to_owned();
    let wrap = rekey["wraps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|wrap| wrap["recipientId"] == FOLDER)
        .unwrap();
    let key = unwrap_container_kek_parent_wrap(
        FOLDER,
        &SERVER_KEY,
        &text(wrap, "kemCipherText"),
        &text(wrap, "wrappedKey"),
    )
    .unwrap();
    keys_in(rekey, key)
}

#[test]
fn a_child_of_a_folder_that_a_forged_member_signed_gets_no_new_key() {
    for group in [ADMIN_GRP, MEMBER_GRP] {
        gives_no_key_of_a_child_folder(group);
    }
}

/// A device that took the forged state before clients refused it has the state's
/// version on record. It stops at the group, whatever the server answers now.
fn stops_at_a_group_it_took_a_forgery_of(group: &'static str) {
    let mut install = Install::new("group-authority-taken", group);
    install.read_folder();
    let folder = install.folder.current.clone();
    let document = install.edit_a_document(&folder);
    let taken = install.forged.head.state_hash.clone();
    let _ = advance_principal_policy_checkpoint(
        &mut install.db,
        "group",
        group,
        ORG_ID,
        2,
        &taken,
        SIGNED_AT,
    )
    .unwrap();

    // The incident's guidance depends on the code: a server that is repaired looks
    // as if it went backwards.
    for (forges_again, code) in [
        (false, KeyingVerificationCode::Rollback),
        (true, KeyingVerificationCode::Unauthorized),
    ] {
        if forges_again {
            install.serve_the_forgery();
        }
        install.restart();
        let (writes, result) = install.sync(&document, &folder, false);
        let Err(SyncError::Keying(refusal)) = &result else {
            panic!("{forges_again}: {result:?}");
        };
        assert_eq!(
            refusal.kind,
            KeyingRefusalKind::Verification(code),
            "{refusal:?}"
        );
        let reported = BTreeSet::from_iter(install.reported());
        assert_eq!(reported, BTreeSet::from([group.to_owned()]));
        let sent: Vec<_> = writes.iter().filter(|it| it.body.is_some()).collect();
        assert!(
            sent.iter().all(|it| it.url.ends_with("/query")),
            "{:?}",
            urls(&writes)
        );
        assert_eq!(install.checkpoint(group), Some(2));
        assert!(has_queued_history_updates(&mut install.db, "documents", LOCAL).unwrap());
    }
}

#[test]
fn a_device_that_took_a_forged_state_stops_and_keeps_the_edit() {
    for group in [ADMIN_GRP, MEMBER_GRP] {
        stops_at_a_group_it_took_a_forgery_of(group);
    }
}
