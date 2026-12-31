//! Collaborator vouching and co-linked public-folder authorization tests for
//! attachment rewrapping during document link-set mutations.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::blobs::{PureRustBulkCrypto, SliceBlobSource};
use crate::sync::SyncError;
use crate::sync::attachments::{AttachmentEventSigner, prepare_blob_encryption};
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::documents::served_organization_link_tests::Link;
use crate::sync::held_people_fixtures::{Person, two_danas};
use crate::sync::mutations::ContainerCreatePlan;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_at,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_root_plan, status_resp,
};
use crate::sync::trust::served_organization_tests::{DOCUMENT, FOLDER, HOME, World, document_in};
use crate::test_support::{AttachmentBindingIds, AttachmentPlace, FixedClock, TestRng};

use super::{
    BINDING, BLOB, BYTES, KEY, ORIGIN, attached_by, case, keys_for, manifest_hash, public_key,
};

/// Shares `case.home` with `collaborator` (without pinning them on Alice's device)
/// and places `DOCUMENT` in that shared folder.
fn share_home_with(case: &mut Link, collaborator: &Person) -> Value {
    let shared = share_container_at(
        &mut SplitMixRng(99),
        &case.home.writer_projection,
        &case.world.alice,
        &collaborator.actor,
        "write",
        "2026-04-01T00:00:00.000Z",
    )
    .0;
    case.document = document_in(&case.world.alice, &shared);
    shared
}

fn assert_refused_unpinned(
    case: &mut Link,
    target: &ContainerCreatePlan,
    result: &Result<bool, SyncError>,
    user_id: &str,
) {
    assert!(
        matches!(
            result,
            Err(SyncError::Keying(r))
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
        ),
        "{result:?}"
    );
    assert_eq!(keys_for(case, target), [[0_u8; 32]; 0]);
    assert_eq!(case.sent.len(), 0);
    assert!(
        get_effective_user_identity_pin(&mut case.world.db, ORIGIN, Some(HOME), user_id)
            .unwrap()
            .is_none(),
        "{user_id} must not be pinned"
    );
}

/// A dishonest server cannot invent a fake identity for an unpinned collaborator
/// who has write access on the folder and forge an attachment binding in their name.
#[test]
fn a_link_refuses_an_attachment_signed_by_an_invented_collaborator() {
    let (mut case, target) = case();
    let [dana, invented] = two_danas(HOME);
    let shared = share_home_with(&mut case, &dana);
    let manifest = manifest_hash(&case);
    case.listed = attached_by(
        &mut case,
        &invented.actor.author,
        &shared,
        DOCUMENT,
        &manifest,
    );
    case.introduce = Some(Box::new(move |req| invented.introduce(req)));
    let result = case.link();
    assert_refused_unpinned(&mut case, &target, &result, dana.id());
}

/// An unpinned collaborator whose real identity and device chain match the folder's
/// `referencedUserDeviceHeads` is vouched, accepted, and pinned after verification.
#[test]
fn a_link_accepts_an_attachment_signed_by_a_vouched_collaborator() {
    let (mut case, target) = case();
    let [dana, _] = two_danas(HOME);
    let dana_id = dana.id().to_owned();
    let shared = share_home_with(&mut case, &dana);
    let manifest = manifest_hash(&case);
    case.listed = attached_by(&mut case, &dana.actor.author, &shared, DOCUMENT, &manifest);
    case.introduce = Some(Box::new(move |req| dana.introduce(req)));
    let result = case.link();
    assert!(result.as_ref().is_ok_and(|linked| *linked), "{result:?}");
    assert_eq!(keys_for(&case, &target), [KEY]);
    assert!(
        get_effective_user_identity_pin(&mut case.world.db, ORIGIN, Some(HOME), &dana_id)
            .unwrap()
            .is_some(),
        "vouched collaborator should be pinned after attachment verification"
    );
}

/// A stranger not named by any folder of the document is refused and never pinned.
#[test]
fn a_link_pins_no_stranger_who_signed_a_listed_attachment() {
    let (mut case, target) = case();
    let manifest = manifest_hash(&case);
    let stranger_author = case.world.stranger.author.clone();
    let folder = case.home.writer_projection.clone();
    case.listed = attached_by(&mut case, &stranger_author, &folder, DOCUMENT, &manifest);
    let result = case.link();
    assert_refused_unpinned(&mut case, &target, &result, "stranger");
}

/// Links `case.document` into `public_plan` and returns a projection where `public_id`
/// is served solely in `linkedContainerPublicPaths` at its post-link `public_after` head.
fn co_linked_public_doc(
    case: &Link,
    public_id: &str,
    public_plan: &ContainerCreatePlan,
    public_after: &Value,
) -> (Value, String, String) {
    let mut tmp_http = DynamicMockHttp::new(|req| {
        if req.url.ends_with("/documents/writer-projections/query") {
            encode_document_query_response(&case.document)
        } else if req.url.ends_with("/containers/writer-projections/query") {
            encode_container_query_response(&[&public_plan.writer_projection])
        } else {
            status_resp(200, &json!({ "attachments": [] }))
        }
    });
    let clock = FixedClock(2_000);
    let mut client = authed_mock_client(&mut tmp_http, &clock);
    let mut tmp_world = World::new();
    let mut tmp_lane = tmp_world.lane();
    let mut tmp_rng = SplitMixRng(0x55);
    let mut tmp_held = HeldProjectionCitations::default();
    let mut tmp_ports = crate::sync::MutationPorts::new(
        &mut tmp_lane,
        &mut tmp_world.db,
        &mut client,
        &PureRustBulkCrypto,
        &mut tmp_rng,
        &mut tmp_held,
    );
    mutate_document_link_set(
        &mut tmp_ports,
        DOCUMENT,
        public_id,
        DocumentLinkSetOp::Link,
        "2026-04-01T00:00:00.000Z",
    )
    .unwrap();
    let mut doc = tmp_lane
        .get_verified_doc_projection_for_reconcile(DOCUMENT)
        .unwrap()
        .clone();
    let leaf_mh = |proj: &Value| {
        proj["path"].as_array().unwrap().last().unwrap()["manifestHash"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let (home_m1, public_m2) = (leaf_mh(&case.home.writer_projection), leaf_mh(public_after));
    doc["authorizingContainerPaths"] = json!([case.home.writer_projection]);
    doc["linkedContainerPublicPaths"] = json!([{
        "containerId": public_id,
        "containerKeyEpoch": 1,
        "path": public_after["path"],
    }]);
    doc["documentContainerManifestHistory"] = json!([
        case.home.writer_projection["path"][0],
        public_plan.writer_projection["path"][0],
        public_after["path"][0],
    ]);
    let kek_targets = json!([
        {
            "containerId": FOLDER,
            "containerManifestHash": home_m1,
            "containerKeyEpochId": case.home.container_key_epoch_id,
            "containerKeyEpoch": 1,
        },
        {
            "containerId": public_id,
            "containerManifestHash": public_m2,
            "containerKeyEpochId": public_plan.container_key_epoch_id,
            "containerKeyEpoch": 1,
        },
    ]);
    let mut linked_mhs = vec![home_m1.clone(), public_m2.clone()];
    linked_mhs.sort();
    let mut linked_ke = vec![
        case.home.container_key_epoch_id.clone(),
        public_plan.container_key_epoch_id.clone(),
    ];
    linked_ke.sort();
    doc["documentKekTargets"] = json!({
        "documentId": DOCUMENT,
        "linkSetManifestHash": doc["documentManifest"]["manifestHash"],
        "documentKeyTargetHash": compute_document_content_key_target_hash(&kek_targets).unwrap(),
        "linkedContainerManifestHashes": linked_mhs,
        "linkedContainerKeyEpochIds": linked_ke,
        "targets": kek_targets,
    });
    (doc, home_m1, public_m2)
}

#[derive(Clone, Copy)]
struct ExtraTarget<'a> {
    id: &'a str,
    plan: &'a ContainerCreatePlan,
    manifest_hash: &'a str,
}

fn listing_with_extra(
    author: &crate::sync::mutations::ContainerMutationAuthor,
    folder: ExtraTarget<'_>,
    extra_target: ExtraTarget<'_>,
    doc_mh: &str,
    seed: u8,
) -> (Value, Vec<u8>) {
    let (aes, source) = (&PureRustBulkCrypto, &SliceBlobSource(BYTES));
    let plan = prepare_blob_encryption(aes, HOME, BLOB, 1, &KEY, &[7; 12], source).unwrap();
    let file = [
        plan.layout.header_bytes.clone(),
        plan.encrypt_chunk(aes, source, 0).unwrap(),
    ]
    .concat();
    let folder_pk = public_key(folder.plan);
    let extra_pk = public_key(extra_target.plan);
    let extra = [(
        extra_target.id,
        extra_target.manifest_hash,
        extra_target.plan.container_key_epoch_id.as_str(),
        extra_pk.as_slice(),
    )];
    let listed = AttachmentPlace {
        signer: AttachmentEventSigner {
            signer_user_id: &author.signer_user_id,
            signer_device_id: &author.signer_device_id,
            signer_public_key: &author.signer_public_key,
            signer_secret_key: &author.signer_secret_key,
        },
        organization_id: HOME,
        container_id: folder.id,
        container_key_epoch_id: &folder.plan.container_key_epoch_id,
        container_public_key: &folder_pk,
        extra_targets: &extra,
    }
    .listing(
        &mut TestRng(seed),
        AttachmentBindingIds::new(BLOB, BINDING, DOCUMENT, "slot-1"),
        (doc_mh, folder.manifest_hash),
        (&KEY, &plan),
    );
    (listed, file)
}

/// A collaborator with write access only through a co-linked public-path folder
/// (`linkedContainerPublicPaths`) who binds an attachment citing a post-link manifest
/// of that folder must be vouched and verified when Alice links the document elsewhere.
#[test]
fn a_link_accepts_an_attachment_bound_through_a_co_linked_public_folder() {
    const PUBLIC: &str = "ctr-public";
    let (mut case, target) = case();
    let [dana, _] = two_danas(HOME);
    let public_plan = make_root_plan(&mut TestRng(59), HOME, PUBLIC, &case.world.alice);
    let (public_after, _) = share_container_at(
        &mut SplitMixRng(101),
        &public_plan.writer_projection,
        &case.world.alice,
        &dana.actor,
        "write",
        "2026-04-01T00:00:00.000Z",
    );
    let (doc, home_m1, public_m2) =
        co_linked_public_doc(&case, PUBLIC, &public_plan, &public_after);
    case.document = doc;
    let doc_mh = manifest_hash(&case);
    let (listed, file) = listing_with_extra(
        &dana.actor.author,
        ExtraTarget {
            id: PUBLIC,
            plan: &public_plan,
            manifest_hash: &public_m2,
        },
        ExtraTarget {
            id: FOLDER,
            plan: &case.home,
            manifest_hash: &home_m1,
        },
        &doc_mh,
        81,
    );
    case.file = Ok(file);
    case.listed = listed;
    case.introduce = Some(Box::new(move |req| dana.introduce(req)));
    let result = case.link();
    assert!(result.as_ref().is_ok_and(|linked| *linked), "{result:?}");
    assert_eq!(keys_for(&case, &target), [KEY]);
    assert_eq!(keys_for(&case, &public_plan), [KEY]);
}

/// A live attachment bound at a newer folder/document manifest or by a newly granted
/// collaborator must evict a stale cached `doc_proj` and retry once against the served head.
#[test]
fn a_link_refreshes_a_cached_document_for_a_newer_attachment() {
    let (mut case, target) = case();
    let [dana, _] = two_danas(HOME);
    // Prime the executor cache with the OLDER document projection (before Dana was granted access).
    let stale_doc = case.document.clone();
    case.exec
        .prime_verified_doc_projection(DOCUMENT.to_owned(), stale_doc);
    // The server now holds the NEWER folder + document projection where Dana has write access
    // and has bound BLOB citing that newer manifest.
    let shared = share_home_with(&mut case, &dana);
    let manifest = manifest_hash(&case);
    case.listed = attached_by(&mut case, &dana.actor.author, &shared, DOCUMENT, &manifest);
    case.introduce = Some(Box::new(move |req| dana.introduce(req)));
    let result = case.link();
    assert!(result.as_ref().is_ok_and(|linked| *linked), "{result:?}");
    assert_eq!(keys_for(&case, &target), [KEY]);
}

/// Per `formal/tla/document-sync/AttachmentKeyReachability.tla`
/// (`RetainedTargetsNeedCiphertext = FALSE` / `LinkedDocumentCanUnlink`),
/// unlinking a folder when all remaining folders retain their committed envelopes
/// must succeed without downloading blob ciphertext even when the blob returns 404.
#[test]
fn an_unlink_retains_existing_envelope_without_reading_unavailable_file() {
    const OTHER: &str = "ctr-other";
    let (mut case, _) = case();
    let other_plan = make_root_plan(&mut TestRng(61), HOME, OTHER, &case.world.alice);
    let (doc, home_m1, other_m1) =
        co_linked_public_doc(&case, OTHER, &other_plan, &other_plan.writer_projection);
    let doc_mh = doc["documentManifest"]["manifestHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let (listed, _) = listing_with_extra(
        &case.world.alice.author,
        ExtraTarget {
            id: FOLDER,
            plan: &case.home,
            manifest_hash: &home_m1,
        },
        ExtraTarget {
            id: OTHER,
            plan: &other_plan,
            manifest_hash: &other_m1,
        },
        &doc_mh,
        82,
    );
    let home_wrapped = listed["attachments"][0]["contentKeyBundle"]["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["containerId"] == FOLDER)
        .unwrap()["wrappedKey"]
        .clone();
    let mut http = DynamicMockHttp::new(|req| {
        if req.url.ends_with("/documents/writer-projections/query") {
            encode_document_query_response(&doc)
        } else if req.url.ends_with("/containers/writer-projections/query") {
            encode_container_query_response(&[&other_plan.writer_projection])
        } else if req.url.ends_with("/download") {
            status_resp(404, &json!({ "error": "unavailable" }))
        } else {
            status_resp(200, &listed)
        }
    });
    let clock = FixedClock(2_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut rng = SplitMixRng(0x4E3);
    let mut held = HeldProjectionCitations::default();
    let mut ports = crate::sync::MutationPorts::new(
        &mut case.exec,
        &mut case.world.db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    let out = mutate_document_link_set(
        &mut ports,
        DOCUMENT,
        OTHER,
        DocumentLinkSetOp::Unlink,
        "2026-04-01T00:00:00.000Z",
    )
    .unwrap();
    assert!(out.mutated);
    assert!(
        !http.requests.iter().any(|r| r.url.ends_with("/download")),
        "retained-only unlink must not download ciphertext"
    );
    let unlink_req = http
        .requests
        .iter()
        .find(|r| r.url.ends_with("/unlink"))
        .unwrap();
    let targets = unlink_req.body.as_ref().unwrap()["body"]["blobRewraps"][0]["targets"]
        .as_array()
        .unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0]["containerId"], FOLDER);
    assert_eq!(targets[0]["wrappedKey"], home_wrapped);
}
