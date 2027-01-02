//! What a new document key needs, and what it makes of the earlier ones.
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use super::*;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::documents::document_link_set_parse::wrap_target_ref_json;
use crate::sync::folders::folder_key_currency::FolderPublicKey;
use crate::sync::keys::content_key_signer_fixture::{ORG, SIGNED_AT};
use crate::sync::keys::crypto_dek::{open_document_dek_keyring, unwrap_document_dek_from_targets};
use crate::sync::keys::crypto_kek::compute_container_kek_material_id;
use crate::sync::tests::sync_container_test_helpers::UserActor;
use crate::test_support::TestRng;

const DOC: &str = "doc-rotated";

fn entry(epoch: u32) -> KeyringEntry {
    let key = Zeroizing::new([u8::try_from(epoch).unwrap(); 32]);
    KeyringEntry {
        epoch,
        name: derive_document_content_key_commitment(DOC, epoch, &key).unwrap(),
        key,
    }
}

#[test]
fn a_new_key_follows_the_last_one_and_goes_to_the_named_folders() {
    let kek = Zeroizing::new([7_u8; 32]);
    let pair = derive_container_kek_wrapping_key_pair("folder-1", &kek).unwrap();
    let public_key = encode_canonical_base64(&pair.public_key);
    let targets = [VerifiedDocWrapTarget {
        id: "folder-1".to_owned(),
        manifest_hash: "a".repeat(64),
        key_epoch_id: compute_container_kek_material_id("folder-1", 1, &kek).unwrap(),
        key_epoch: 1,
        public_key: FolderPublicKey::from_verified_path(&public_key, None),
    }];
    let named = Value::Array(targets.iter().map(wrap_target_ref_json).collect());
    let target_hash = compute_document_content_key_target_hash(&named).unwrap();
    let keks_with = |kek| {
        let mut keks = StringMap::new();
        let _ = keks.insert(targets[0].key_epoch_id.clone(), Zeroizing::new(kek));
        keks
    };
    let (held, other) = (keks_with(*kek), keks_with([8; 32]));
    let link_set_hash = "b".repeat(64);
    let author = UserActor::new(&mut TestRng(3), ORG, "alice", "root").author;
    let entries = [entry(1), entry(2)];
    let rotation = DekRotation {
        document_id: DocumentId::new(DOC),
        organization_id: OrganizationId::new(ORG),
        link_set_manifest_hash: ManifestHash::new(&link_set_hash),
        stale_epoch: 2,
        stale_commitment: &entries[1].name,
        prior_entries: &entries,
        targets: &targets,
        target_hash: &target_hash,
        collected_keks: &held,
        auth_hashes: &[targets[0].manifest_hash.clone()],
        author: &author,
        signed_at: SIGNED_AT,
    };
    let rotate = |rotation: &DekRotation<'_>| {
        rotate_document_dek(&PureRustBulkCrypto, &mut TestRng(4), rotation)
    };

    let rotated = rotate(&rotation).unwrap();
    assert_eq!(rotated.content_key_epoch, 3);
    let keyring = &rotated.request_bundle["sealedKeyring"];
    let opened = open_document_dek_keyring(
        &PureRustBulkCrypto,
        DOC,
        3,
        &rotated.content_key_commitment,
        keyring["iv"].as_str().unwrap(),
        keyring["sealed"].as_str().unwrap(),
        &rotated.new_dek,
    )
    .unwrap();
    let keys = |entries: &[KeyringEntry]| -> Vec<_> {
        entries
            .iter()
            .map(|entry| (entry.epoch, *entry.key))
            .collect()
    };
    assert_eq!(keys(&opened), keys(&entries));

    let opened = unwrap_document_dek_from_targets(
        DOC,
        3,
        &rotated.content_key_commitment,
        rotated.request_bundle["targets"].as_array(),
        &held,
    );
    assert_eq!(opened.unwrap().unwrap(), rotated.new_dek);

    let refusals = [
        (
            DekRotation {
                collected_keks: &other,
                ..rotation
            },
            "public key disagrees with held KEK",
        ),
        (
            DekRotation {
                prior_entries: &entries[..1],
                ..rotation
            },
            "missing prior document DEK",
        ),
        (
            DekRotation {
                target_hash: &link_set_hash,
                ..rotation
            },
            "targetHash disagrees",
        ),
    ];
    for (rotation, reason) in refusals {
        let refused = rotate(&rotation).err().unwrap().to_string();
        assert!(refused.contains(reason), "{refused}");
    }
}
