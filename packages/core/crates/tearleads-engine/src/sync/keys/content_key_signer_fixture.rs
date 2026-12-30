//! Signed content-key bundles for a document that is linked to some folders.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor};

use crate::sync::keys::content_key_signer_folder::FIRST_KEY;
use crate::sync::keys::crypto_dek::{
    DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE, derive_document_content_key_commitment,
};
use crate::sync::keys::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    compute_document_dek_bridge_hash, sign_document_content_key_bundle,
    wrap_document_dek_for_container,
};
use crate::sync::mutations::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
};

pub(in crate::sync) const ORG: &str = "org-1";
pub(in crate::sync) const DOC: &str = "33333333-4444-4555-8666-777777777777";
pub(in crate::sync) const SIGNED_AT: &str = "2026-04-01T00:00:00.000Z";

/// The folder that a container writer projection ends in.
struct Leaf<'a> {
    container_id: &'a str,
    manifest_hash: &'a str,
    key_epoch_id: &'a str,
    key_epoch: u32,
    key_public_key: &'a str,
}

fn org_of(folder: &Value) -> &str {
    folder
        .get("organizationId")
        .and_then(Value::as_str)
        .or_else(|| {
            folder
                .get("path")
                .and_then(Value::as_array)
                .and_then(|p| p.last())
                .and_then(|b| b.pointer("/state/organizationId"))
                .and_then(Value::as_str)
        })
        .unwrap_or(ORG)
}

fn leaf_of(projection: &Value) -> Leaf<'_> {
    let bundle = projection["path"].as_array().unwrap().last().unwrap();
    let level = projection["containerKeks"]
        .as_array()
        .unwrap()
        .last()
        .unwrap();
    Leaf {
        container_id: bundle["state"]["containerId"].as_str().unwrap(),
        manifest_hash: bundle["manifestHash"].as_str().unwrap(),
        key_epoch_id: level["containerKeyEpochId"].as_str().unwrap(),
        key_epoch: u32::try_from(level["containerKeyEpoch"].as_u64().unwrap()).unwrap(),
        key_public_key: bundle["state"]["containerKeyPublicKey"].as_str().unwrap(),
    }
}

/// A document, the folders it is in, and every folder state that it cites.
pub(in crate::sync) struct LinkedDocument {
    pub(in crate::sync) manifest: Value,
    pub(in crate::sync) history: Vec<Value>,
    pub(in crate::sync) folders: Vec<Value>,
    pub(in crate::sync) commitment: String,
    linked: Vec<Value>,
}

fn path_hashes<'a>(projections: impl IntoIterator<Item = &'a Value>) -> Vec<String> {
    let mut hashes: Vec<String> = projections
        .into_iter()
        .flat_map(|projection| projection["path"].as_array().unwrap())
        .map(|level| level["manifestHash"].as_str().unwrap().to_owned())
        .collect();
    hashes.sort();
    hashes.dedup();
    hashes
}

/// Links [`DOC`] into `folder`, signed by `author`: as a new document whose
/// first key is `first_key`, or as one more folder of `previous`.
pub(in crate::sync) fn link_document(
    rng: &mut SplitMixRng,
    folder: &Value,
    author: &UserActor,
    first_key: &[u8; 32],
    previous: Option<&LinkedDocument>,
) -> LinkedDocument {
    let commitment = derive_document_content_key_commitment(DOC, 1, first_key).unwrap();
    let mut linked = previous.map_or_else(Vec::new, |document| document.linked.clone());
    linked.push(folder.clone());
    let event = ("document.link", folder, linked.as_slice());
    let mut document = change_link_set(rng, event, author, &linked, previous);
    document.commitment = commitment;
    document
}

/// Takes the document out of `folder` again.
pub(in crate::sync) fn unlink_document(
    rng: &mut SplitMixRng,
    folder: &Value,
    author: &UserActor,
    previous: &LinkedDocument,
) -> LinkedDocument {
    let mut linked = previous.linked.clone();
    linked.retain(|it| leaf_of(it).container_id != leaf_of(folder).container_id);
    let event = ("document.unlink", folder, previous.linked.as_slice());
    let mut document = change_link_set(rng, event, author, &linked, Some(previous));
    document.commitment.clone_from(&previous.commitment);
    document
}

/// Signs `event`: its type, the folder it is about, and the folders it cites.
fn change_link_set(
    rng: &mut SplitMixRng,
    event: (&str, &Value, &[Value]),
    author: &UserActor,
    linked: &[Value],
    previous: Option<&LinkedDocument>,
) -> LinkedDocument {
    let (event_type, folder, cited) = event;
    let leaf = leaf_of(folder);
    let mut ids: Vec<&str> = linked.iter().map(|it| leaf_of(it).container_id).collect();
    ids.sort_unstable();
    let mut history = previous.map_or_else(Vec::new, |document| document.history.clone());
    history.extend(previous.map(|document| document.manifest.clone()));
    let mut folders = previous.map_or_else(Vec::new, |document| document.folders.clone());
    for state in linked {
        if !folders.contains(state) {
            folders.push(state.clone());
        }
    }
    let epoch = history.len() + 1;
    let previous_hash =
        previous.map(|document| document.manifest["manifestHash"].as_str().unwrap());
    let body = json!({
        "blobRewraps": [], "eventType": event_type,
        "containerId": leaf.container_id, "containerManifestHash": leaf.manifest_hash,
    });
    let org_id = org_of(folder);
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: DOC,
            organization_id: org_id,
            event_type,
            previous_manifest_hash: previous_hash,
            dependency_manifest_hashes: &path_hashes(cited),
            body: &body,
            event_id: &format!("00000000-0000-4000-8000-00000000010{epoch}"),
            signed_at: SIGNED_AT,
        },
        &author.author,
    )
    .unwrap();
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": DOC, "organizationId": org_id, "epoch": epoch,
        "previousManifestHash": previous_hash, "eventHash": signed.event_hash,
        "linkedContainerIds": ids,
    }))
    .unwrap();
    LinkedDocument {
        manifest: json!({
            "event": { "body": body, "event": signed.event, "eventHash": signed.event_hash },
            "manifest": derived.manifest, "manifestHash": derived.manifest_hash,
            "state": derived.state,
        }),
        history,
        folders,
        commitment: String::new(),
        linked: linked.to_vec(),
    }
}

/// What a bundle says: who signed it, for which folder states, and its key.
pub(in crate::sync) struct BundleSpec<'a> {
    pub(in crate::sync) signer: &'a UserActor,
    pub(in crate::sync) epoch: u32,
    pub(in crate::sync) key: &'a [u8; 32],
    /// The folder states that the signer claims to have signed at.
    pub(in crate::sync) opening: &'a [&'a Value],
    /// The folder states that the key is wrapped to.
    pub(in crate::sync) targets: &'a [&'a Value],
}

/// A served content-key bundle. A bundle of epoch 2 has a predecessor bridge of
/// random bytes: nobody but a holder of the first key could seal a real one.
pub(in crate::sync) fn content_key_bundle(
    rng: &mut SplitMixRng,
    document: &LinkedDocument,
    spec: &BundleSpec<'_>,
) -> Value {
    content_key_bundle_citing(rng, document, spec, spec.opening)
}

/// The key that `spec` made for `opened`, as it is served once the document is
/// at `current` with no new key.
pub(in crate::sync) fn carried_key_bundle(
    rng: &mut SplitMixRng,
    opened: &LinkedDocument,
    spec: &BundleSpec<'_>,
    current: &LinkedDocument,
) -> Value {
    let mut bundle = content_key_bundle(rng, opened, spec);
    bundle["linkSetManifestHash"] = current.manifest["manifestHash"].clone();
    bundle
}

/// [`content_key_bundle`], whose signer claims access through `authorizing`.
pub(in crate::sync) fn content_key_bundle_citing(
    rng: &mut SplitMixRng,
    document: &LinkedDocument,
    spec: &BundleSpec<'_>,
    authorizing: &[&Value],
) -> Value {
    let commitment = derive_document_content_key_commitment(DOC, spec.epoch, spec.key).unwrap();
    let (targets, wrapped): (Vec<Value>, Vec<Value>) = spec
        .targets
        .iter()
        .map(|folder| {
            let leaf = leaf_of(folder);
            let target = DocumentDekWrapTarget {
                document_id: DOC,
                content_key_epoch: spec.epoch,
                container_id: leaf.container_id,
                container_manifest_hash: leaf.manifest_hash,
                container_key_epoch_id: leaf.key_epoch_id,
                container_key_epoch: leaf.key_epoch,
                container_public_key_b64: leaf.key_public_key,
            };
            let envelope = wrap_document_dek_for_container(rng, &target, spec.key).unwrap();
            (envelope.target_ref_json(), envelope.to_json())
        })
        .unzip();
    let (bridge, bridge_hash, keyring_hash) = if spec.epoch == 1 {
        (Value::Null, Value::Null, Value::Null)
    } else {
        let bridge = json!({
            "version": 1, "wrappingSuite": DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
            "documentId": DOC,
            "predecessorEpoch": 1, "predecessorCommitment": document.commitment,
            "successorEpoch": 2, "successorCommitment": commitment,
            "iv": encode_canonical_base64(&[7; 12]),
            "wrappedKey": encode_canonical_base64(&[9; 48]),
        });
        let hash = compute_document_dek_bridge_hash(&bridge).unwrap();
        (bridge, json!(hash), json!("ab".repeat(32)))
    };
    let mut opening: Vec<&str> = spec
        .opening
        .iter()
        .map(|it| leaf_of(it).manifest_hash)
        .collect();
    opening.sort_unstable();
    let link_set = &document.manifest["manifestHash"];
    let author = &spec.signer.author;
    let org_id = document.linked.first().map_or(ORG, org_of);
    let signed = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1, "documentId": DOC, "organizationId": org_id,
            "linkSetManifestHash": link_set,
            "openingContainerManifestHashes": opening,
            "authorizingManifestHashes": path_hashes(authorizing.iter().copied()),
            "contentKeyEpoch": spec.epoch, "contentKeyCommitment": commitment,
            "predecessorBridgeHash": bridge_hash, "sealedKeyringHash": keyring_hash,
            "signerUserId": author.signer_user_id, "signerDeviceId": author.signer_device_id,
            "signerKeyFingerprint": author.signer_key_fingerprint(), "signedAt": SIGNED_AT,
        }),
        &author.signer_secret_key,
    )
    .unwrap();
    json!({
        "documentId": DOC, "contentKeyEpoch": spec.epoch, "contentKeyCommitment": commitment,
        "linkSetManifestHash": link_set,
        "targetHash": compute_document_content_key_target_hash(&json!(targets)).unwrap(),
        "signedBundle": signed.signed_bundle, "bundleHash": signed.bundle_hash,
        "predecessorBridge": bridge, "sealedKeyring": Value::Null,
        "targets": wrapped,
    })
}

/// The document as `author` put it into each of the folders in `made_in`, with one key
/// for all of them, while those are at `current`.
pub(in crate::sync) fn document_made_in(
    author: &UserActor,
    made_in: &[&Value],
    current: &[&Value],
) -> Value {
    let (rng, key) = (&mut SplitMixRng(0xD0C), &FIRST_KEY);
    let mut document = link_document(rng, made_in[0], author, key, None);
    for folder in &made_in[1..] {
        document = link_document(rng, folder, author, key, Some(&document));
    }
    let spec = BundleSpec {
        signer: author,
        epoch: 1,
        key,
        opening: made_in,
        targets: made_in,
    };
    let bundle = content_key_bundle(&mut SplitMixRng(3), &document, &spec);
    document_projection(&document, current, made_in, &bundle)
}

/// The writer projection of the document while its folders are at `current`.
/// As the API does, it serves the path of every folder state that the document
/// or its key cites, here `cited` and those the document was linked into, and the
/// states before them.
pub(in crate::sync) fn document_projection(
    document: &LinkedDocument,
    current: &[&Value],
    cited: &[&Value],
    bundle: &Value,
) -> Value {
    let targets: Vec<Value> = current
        .iter()
        .map(|folder| {
            let leaf = leaf_of(folder);
            json!({
                "containerId": leaf.container_id, "containerManifestHash": leaf.manifest_hash,
                "containerKeyEpochId": leaf.key_epoch_id, "containerKeyEpoch": leaf.key_epoch,
            })
        })
        .collect();
    let of_targets = |field: &str| {
        targets
            .iter()
            .map(|it| it[field].clone())
            .collect::<Value>()
    };
    let paths = document.folders.iter().chain(cited.iter().copied());
    let earlier = paths
        .clone()
        .flat_map(|folder| folder["containerKeks"].as_array().unwrap())
        .flat_map(|level| level["containerManifestHistory"].as_array().unwrap());
    let org_id = document.linked.first().map_or(ORG, org_of);
    json!({
        "documentId": DOC, "organizationId": org_id,
        "documentManifest": document.manifest,
        "documentManifestHistory": document.history,
        "documentContainerManifestHistory": earlier.cloned().collect::<Value>(),
        "documentManifestContainerPaths":
            paths.map(|folder| folder["path"].clone()).collect::<Value>(),
        "authorizingContainerPaths": current,
        "linkedContainerPublicPaths": [],
        "contentKeyBundle": bundle,
        "documentKekTargets": {
            "documentId": DOC, "linkSetManifestHash": document.manifest["manifestHash"],
            "documentKeyTargetHash":
                compute_document_content_key_target_hash(&json!(targets)).unwrap(),
            "linkedContainerManifestHashes": of_targets("containerManifestHash"),
            "linkedContainerKeyEpochIds": of_targets("containerKeyEpochId"),
            "targets": targets,
        },
    })
}
