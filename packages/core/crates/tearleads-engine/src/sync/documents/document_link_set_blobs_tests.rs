//! What the server may list as attachments of a document that is linked into another
//! folder. Whoever reads that folder gets the key of everything in the list.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::decode_canonical_base64;

use crate::blobs::{PureRustBulkCrypto, SliceBlobSource};
use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentEventSigner, BlobContentKeyTargetRef, parse_blob_wrapped_key_targets,
    prepare_blob_encryption, unwrap_blob_content_key_from_targets, wrap_blob_content_key_targets,
};
use crate::sync::documents::served_organization_link_tests::Link;
use crate::sync::ids::{BlobId, DocumentId};
use crate::sync::mutations::{ContainerCreatePlan, ContainerMutationAuthor};
use crate::sync::tests::sync_container_test_helpers::{make_root_plan, status_resp};
use crate::sync::trust::served_organization_tests::{DOCUMENT, FOLDER, HOME, World};
use crate::test_support::{AttachmentBindingIds, AttachmentPlace, TestRng, blob_kek_targets_json};

#[path = "document_link_set_blobs_signers_tests.rs"]
mod signers;

const ORIGIN: &str = "https://api.tearleads.test";
const TARGET: &str = "ctr-target";
const PRIVATE: &str = "doc-private";
const BLOB: &str = "66666666-6666-4666-8666-666666666666";
const BINDING: &str = "binding-x";
const KEY: [u8; 32] = [0x5C; 32];
const BYTES: &[u8] = b"a photo that only the people in this folder may see";

/// Alice links `DOCUMENT` from `FOLDER` into her other folder, which is the second.
fn case() -> (Link, ContainerCreatePlan) {
    let target = make_root_plan(&mut TestRng(53), HOME, TARGET, &World::new().alice);
    (Link::new(target.writer_projection.clone()), target)
}

fn public_key(folder: &ContainerCreatePlan) -> Vec<u8> {
    decode_canonical_base64(&folder.container_key_public_key).unwrap()
}

/// The list of one attachment that `author` bound to `document_id` in `folder_proj`. The
/// server has its file.
fn attached_by(
    case: &mut Link,
    author: &ContainerMutationAuthor,
    folder_proj: &Value,
    document_id: &str,
    manifest_hash: &str,
) -> Value {
    let folder = &folder_proj["path"];
    let folder_hash = folder.as_array().unwrap().last().unwrap()["manifestHash"].clone();
    let (aes, source) = (&PureRustBulkCrypto, &SliceBlobSource(BYTES));
    let plan = prepare_blob_encryption(aes, HOME, BLOB, 1, &KEY, &[7; 12], source).unwrap();
    let chunk = plan.encrypt_chunk(aes, source, 0).unwrap();
    case.file = Ok([plan.layout.header_bytes.clone(), chunk].concat());
    let place = AttachmentPlace {
        signer: AttachmentEventSigner {
            signer_user_id: &author.signer_user_id,
            signer_device_id: &author.signer_device_id,
            signer_public_key: &author.signer_public_key,
            signer_secret_key: &author.signer_secret_key,
        },
        organization_id: HOME,
        container_id: FOLDER,
        container_key_epoch_id: &case.home.container_key_epoch_id,
        container_public_key: &public_key(&case.home),
        extra_targets: &[],
    };
    place.listing(
        &mut TestRng(71),
        AttachmentBindingIds::new(BLOB, BINDING, document_id, "slot-1"),
        (manifest_hash, folder_hash.as_str().unwrap()),
        (&KEY, &plan),
    )
}

/// The list of one attachment that Alice bound to `document_id` in `FOLDER`. The
/// server has its file.
fn attached_to(case: &mut Link, document_id: &str, manifest_hash: &str) -> Value {
    let author = case.world.alice.author.clone();
    let folder = case.home.writer_projection.clone();
    attached_by(case, &author, &folder, document_id, manifest_hash)
}

fn manifest_hash(case: &Link) -> String {
    let hash = &case.document["documentManifest"]["manifestHash"];
    hash.as_str().unwrap().to_owned()
}

/// The attachment keys that whoever reads `folder` got from what was sent.
fn keys_for(case: &Link, folder: &ContainerCreatePlan) -> Vec<[u8; 32]> {
    let keks = StringMap::from([(
        folder.container_key_epoch_id.clone(),
        folder.container_kek.clone(),
    )]);
    let rewraps = case
        .sent
        .iter()
        .flat_map(|sent| sent["body"]["blobRewraps"].as_array().unwrap());
    rewraps
        .filter_map(|rewrap| {
            let targets = rewrap["targets"].as_array().unwrap();
            let parsed = parse_blob_wrapped_key_targets(targets);
            unwrap_blob_content_key_from_targets(
                BlobId::new(BLOB),
                1,
                BINDING,
                DocumentId::new(DOCUMENT),
                &parsed,
                &keks,
            )
            .ok()
        })
        .map(|key| *key)
        .collect()
}

fn refused(result: &Result<bool, SyncError>) -> bool {
    result.is_err()
}

/// The harness itself: the key of the document's own attachment goes along, and the
/// source folder's committed envelope bytes are preserved for API immutability.
#[test]
fn control_a_link_takes_the_documents_own_attachment_along() {
    let (mut case, target) = case();
    let manifest = manifest_hash(&case);
    case.listed = attached_to(&mut case, DOCUMENT, &manifest);
    let source_wrapped =
        case.listed["attachments"][0]["contentKeyBundle"]["targets"][0]["wrappedKey"].clone();
    let result = case.link();
    assert!(result.as_ref().is_ok_and(|linked| *linked), "{result:?}");
    assert_eq!(keys_for(&case, &target), [KEY]);
    let sent_home = case.sent[0]["body"]["blobRewraps"][0]["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["containerId"] == FOLDER)
        .unwrap();
    assert_eq!(sent_home["wrappedKey"], source_wrapped);
}

/// An envelope names the blob and the folder under its signature, but no document. So
/// the server can list it under any document of that folder.
#[test]
fn a_link_gives_away_no_key_of_another_documents_attachment() {
    let (mut case, target) = case();
    let mut listed = attached_to(&mut case, PRIVATE, &"ab".repeat(32));
    listed["attachments"][0]["contentKeyBundle"]["targets"][0]["documentId"] = json!(DOCUMENT);
    case.listed = listed;
    let result = case.link();
    assert_eq!(keys_for(&case, &target), [[0_u8; 32]; 0], "the key is out");
    assert_eq!(case.sent.len(), 0);
    assert!(refused(&result), "{result:?}");
}

fn target_ref_for(container_id: &str, folder: &ContainerCreatePlan) -> BlobContentKeyTargetRef {
    let manifest_hash = folder.writer_projection["path"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()["manifestHash"]
        .as_str()
        .unwrap()
        .to_owned();
    BlobContentKeyTargetRef {
        binding_id: BINDING.to_owned(),
        document_id: DOCUMENT.to_owned(),
        container_id: container_id.to_owned(),
        container_manifest_hash: manifest_hash,
        container_key_epoch_id: folder.container_key_epoch_id.clone(),
        container_key_epoch: 1,
    }
}

fn sealed_envelope(
    container_id: &str,
    folder: &ContainerCreatePlan,
    key: &[u8; 32],
    seed: u8,
) -> Value {
    let target_ref = target_ref_for(container_id, folder);
    let keys = StringMap::from([(folder.container_key_epoch_id.clone(), public_key(folder))]);
    wrap_blob_content_key_targets(&mut TestRng(seed), BLOB, 1, key, &[target_ref], &keys)
        .unwrap()
        .pop()
        .unwrap()
}

/// Anybody can seal an envelope to the folder's public key. The user would sign a key
/// that opens nothing, and the attachment would be lost in the new folder.
#[test]
fn a_link_signs_no_attachment_key_that_the_server_made_up() {
    let (mut case, target) = case();
    let manifest = manifest_hash(&case);
    let mut listed = attached_to(&mut case, DOCUMENT, &manifest);
    let made_up = sealed_envelope(FOLDER, &case.home, &[0xEE; 32], 72);
    listed["attachments"][0]["contentKeyBundle"]["targets"] = Value::Array(vec![made_up]);
    case.listed = listed;
    let result = case.link();
    assert_eq!(
        keys_for(&case, &target),
        [[0_u8; 32]; 0],
        "a false key is signed"
    );
    assert_eq!(case.sent.len(), 0);
    assert!(refused(&result), "{result:?}");
}

/// What the server answers for the file says nothing about the right to link the
/// document. So the link waits, and the user does not lose the change.
#[test]
fn a_link_waits_while_the_file_cannot_be_read() {
    for status in [403, 404, 503] {
        let (mut case, _) = case();
        let manifest = manifest_hash(&case);
        case.listed = attached_to(&mut case, DOCUMENT, &manifest);
        case.file = Err(status);
        let result = case.link();
        let waits = matches!(&result, Err(error) if error.is_transient_failure());
        assert!(waits, "{status}: {result:?}");
        assert_eq!(case.sent.len(), 0, "{status}");
    }
}

/// The server may send other bytes than those whose hash the author signed.
#[test]
fn a_link_relies_on_no_file_that_its_author_did_not_sign() {
    let (mut case, _) = case();
    let manifest = manifest_hash(&case);
    case.listed = attached_to(&mut case, DOCUMENT, &manifest);
    if let Ok(bytes) = &mut case.file {
        *bytes.last_mut().unwrap() ^= 1;
    }
    let result = case.link();
    assert_eq!((case.downloads, case.sent.len()), (1, 0));
    assert!(refused(&result), "{result:?}");
}

/// The key that opened the file once still does when the link is signed again.
#[test]
fn a_link_that_is_sent_again_reads_the_file_once() {
    let (mut case, target) = case();
    let manifest = manifest_hash(&case);
    case.listed = attached_to(&mut case, DOCUMENT, &manifest);
    case.refuses_first = true;
    let result = case.link();
    assert!(result.as_ref().is_ok_and(|linked| *linked), "{result:?}");
    assert_eq!((case.downloads, case.sent.len()), (1, 2));
    assert_eq!(keys_for(&case, &target), [KEY, KEY]);
}

/// Injecting a forged or corrupt envelope for the destination folder into
/// `contentKeyBundle.targets` must never bypass `ProvenKeys::check` or be retained
/// in the signed `blobRewraps`.
#[test]
fn a_link_never_retains_a_server_forged_destination_envelope() {
    // 1. Conflicting forged key for TARGET alongside FOLDER's valid key (either order): refused.
    for forged_first in [true, false] {
        let (mut case, target) = case();
        let manifest = manifest_hash(&case);
        let mut listed = attached_to(&mut case, DOCUMENT, &manifest);
        let forged = sealed_envelope(TARGET, &target, &[0xEE; 32], 73);
        let targets = listed["attachments"][0]["contentKeyBundle"]["targets"]
            .as_array_mut()
            .unwrap();
        if forged_first {
            targets.insert(0, forged);
        } else {
            targets.push(forged);
        }
        case.listed = listed;
        let result = case.link();
        assert!(refused(&result), "forged_first={forged_first}: {result:?}");
        assert_eq!(case.sent.len(), 0);
        assert_eq!(keys_for(&case, &target), [[0_u8; 32]; 0]);
    }

    // 2. Corrupt (un-unwrappable) envelope for TARGET alongside FOLDER's valid key:
    //    must prove the real key and re-wrap TARGET cleanly instead of retaining garbage.
    {
        let (mut case, target) = case();
        let manifest = manifest_hash(&case);
        let mut listed = attached_to(&mut case, DOCUMENT, &manifest);
        let mut corrupt = sealed_envelope(TARGET, &target, &[0xEE; 32], 73);
        corrupt["wrappedKey"] = json!("not-valid-base64!!!");
        listed["attachments"][0]["contentKeyBundle"]["targets"]
            .as_array_mut()
            .unwrap()
            .insert(0, corrupt);
        case.listed = listed;
        let result = case.link();
        assert!(result.as_ref().is_ok_and(|linked| *linked), "{result:?}");
        assert_eq!(case.downloads, 1);
        assert_eq!(keys_for(&case, &target), [KEY]);
    }

    // 3. Forged wrong key sealed to BOTH FOLDER and TARGET, WITH TARGET also forged
    //    into server-computed `blobKekTargets`: TARGET is not yet in `current_linked`,
    //    so `prepare_blob_rewraps` refuses to retain it and `ProvenKeys::check` runs.
    {
        let (mut case, target) = case();
        let manifest = manifest_hash(&case);
        let mut listed = attached_to(&mut case, DOCUMENT, &manifest);
        let forged_home = sealed_envelope(FOLDER, &case.home, &[0xEE; 32], 74);
        let forged_target = sealed_envelope(TARGET, &target, &[0xEE; 32], 73);
        let forged_refs = [
            target_ref_for(FOLDER, &case.home),
            target_ref_for(TARGET, &target),
        ];
        let (mut forged_projection, _) =
            blob_kek_targets_json(BLOB, HOME, BINDING, &manifest, &forged_refs);
        forged_projection["targets"] = Value::Array(
            forged_refs
                .iter()
                .map(BlobContentKeyTargetRef::to_json)
                .collect(),
        );
        let orig_targets = listed["attachments"][0]["blobKekTargets"]["targets"].clone();
        listed["attachments"][0]["writeAuthorization"]["targets"] = orig_targets;
        listed["attachments"][0]["blobKekTargets"] = forged_projection;
        listed["attachments"][0]["contentKeyBundle"]["targets"] =
            Value::Array(vec![forged_home, forged_target]);
        case.listed = listed;
        let result = case.link();
        assert!(refused(&result), "{result:?}");
        assert_eq!(case.downloads, 1);
        assert_eq!(case.sent.len(), 0);
        assert_eq!(keys_for(&case, &target), [[0_u8; 32]; 0]);
    }
}

/// A duplicate or corrupt envelope for an already-linked source folder must be refused
/// instead of being retained into `blobRewraps`.
#[test]
fn a_link_refuses_duplicate_or_corrupt_retained_source_envelope() {
    for duplicate in [true, false] {
        let (mut case, target) = case();
        let manifest = manifest_hash(&case);
        let mut listed = attached_to(&mut case, DOCUMENT, &manifest);
        let mut corrupt = sealed_envelope(FOLDER, &case.home, &[0xEE; 32], 75);
        corrupt["wrappedKey"] = json!("not-valid-base64!!!");
        let targets = listed["attachments"][0]["contentKeyBundle"]["targets"]
            .as_array_mut()
            .unwrap();
        if duplicate {
            targets.insert(0, corrupt);
        } else {
            targets[0] = corrupt;
        }
        case.listed = listed;
        let result = case.link();
        assert!(refused(&result), "duplicate={duplicate}: {result:?}");
        assert_eq!(case.sent.len(), 0);
        assert_eq!(keys_for(&case, &target), [[0_u8; 32]; 0]);
    }
}

/// `403 organization_two_factor_required` on attachment download must surface rather
/// than be hidden behind a generic transient network error.
#[test]
fn a_link_surfaces_two_factor_required_from_blob_download() {
    let (mut case, _) = case();
    let manifest = manifest_hash(&case);
    case.listed = attached_to(&mut case, DOCUMENT, &manifest);
    case.introduce = Some(Box::new(|req| {
        req.url.ends_with("/download").then(|| {
            status_resp(
                403,
                &json!({ "error": "2fa required", "code": "organization_two_factor_required" }),
            )
        })
    }));
    let result = case.link();
    assert!(
        matches!(
            &result,
            Err(SyncError::HttpStatus(http))
                if http.status == 403
                    && http.code.as_deref() == Some("organization_two_factor_required")
        ),
        "{result:?}"
    );
    assert_eq!(case.sent.len(), 0);
}
