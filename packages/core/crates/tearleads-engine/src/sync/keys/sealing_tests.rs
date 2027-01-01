//! What the keyrings and bridges of containers and documents both refuse.

#![allow(clippy::unwrap_used, clippy::panic)]

use tearleads_client::ports::RngPort;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::limits::{MAX_CONTAINER_KEY_EPOCH, MAX_DOCUMENT_CONTENT_KEY_EPOCH};
use zeroize::Zeroizing;

use super::crypto_dek::{
    derive_document_content_key_commitment, derive_document_dek_artifact_seal_key,
    document_dek_keyring_aad, document_dek_predecessor_bridge_aad, open_document_dek_keyring,
    open_document_dek_predecessor_bridge,
};
use super::crypto_dek_seal::{seal_document_dek_keyring, seal_document_dek_predecessor_bridge};
use super::crypto_kek::{
    CONTAINER_KEK_KEYRING_SEAL_SUITE, CONTAINER_KEK_MATERIAL_ID_PREFIX, ContainerKekKeyringWire,
    compute_container_kek_material_id, container_kek_keyring_aad,
    container_kek_predecessor_bridge_aad, open_container_kek_keyring,
    open_container_kek_predecessor_bridge,
};
use super::crypto_kek_seal::{seal_container_kek_keyring, seal_container_kek_predecessor_bridge};
use super::epoch_keys::{KeyringEntry, SealedBridge};
use super::sealing::{EpochKey, KeyringPlaintext, SealBridgeInput, seal_with_fresh_iv};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::{SyncError, decode_sha256_hex};
use crate::test_support::TestRng;

const ID: &str = "object-1";
const A: [u8; 32] = [0x0a; 32];
const B: [u8; 32] = [0x0b; 32];
const C: [u8; 32] = [0x0c; 32];

#[derive(Debug, Clone, Copy)]
enum Kind {
    Container,
    Document,
}

impl Kind {
    const BOTH: [Self; 2] = [Self::Container, Self::Document];

    const fn max_epoch(self) -> u32 {
        match self {
            Self::Container => MAX_CONTAINER_KEY_EPOCH,
            Self::Document => MAX_DOCUMENT_CONTENT_KEY_EPOCH,
        }
    }

    fn name_of(self, epoch: u32, key: &[u8; 32]) -> String {
        match self {
            Self::Container => compute_container_kek_material_id(ID, epoch, key),
            Self::Document => derive_document_content_key_commitment(ID, epoch, key),
        }
        .unwrap()
    }

    fn entry(self, epoch: u32, key: [u8; 32]) -> KeyringEntry {
        KeyringEntry {
            epoch,
            name: self.name_of(epoch, &key),
            key: Zeroizing::new(key),
        }
    }

    fn seal_keyring(
        self,
        object_id: &str,
        newest: &KeyringEntry,
        entries: &[KeyringEntry],
    ) -> Result<(), SyncError> {
        let (crypto, mut rng) = (PureRustBulkCrypto, TestRng(5));
        let (epoch, name, key) = (newest.epoch, &newest.name, &newest.key);
        match self {
            Self::Container => {
                seal_container_kek_keyring(&crypto, &mut rng, object_id, epoch, key, name, entries)
                    .map(drop)
            }
            Self::Document => {
                seal_document_dek_keyring(&crypto, &mut rng, object_id, epoch, name, key, entries)
                    .map(drop)
            }
        }
    }

    /// Opens a keyring as another client may have sealed it, without checking its keys.
    fn open_keyring(
        self,
        newest: &KeyringEntry,
        entries: &[KeyringEntry],
    ) -> Result<(), SyncError> {
        let (crypto, mut rng) = (PureRustBulkCrypto, TestRng(5));
        let (epoch, name, key) = (newest.epoch, newest.name.clone(), &newest.key);
        let count = u32::try_from(entries.len()).unwrap();
        let mut plaintext = KeyringPlaintext::for_entries(count).unwrap();
        for entry in entries {
            let digest = entry
                .name
                .trim_start_matches(CONTAINER_KEK_MATERIAL_ID_PREFIX);
            plaintext.push(&decode_sha256_hex(digest).unwrap(), &entry.key);
        }
        let mut seal = |key: &[u8; 32], aad: &[u8]| {
            seal_with_fresh_iv(&crypto, &mut rng, key, aad, plaintext.as_bytes()).unwrap()
        };
        match self {
            Self::Container => {
                let (iv, sealed) = seal(key, &container_kek_keyring_aad(ID, &name).unwrap());
                let keyring = container_keyring(name, iv, sealed);
                open_container_kek_keyring(&crypto, &keyring, epoch, key).map(drop)
            }
            Self::Document => {
                let seal_key = derive_document_dek_artifact_seal_key(ID, epoch, key, true).unwrap();
                let aad = document_dek_keyring_aad(ID, epoch, &name).unwrap();
                let (iv, sealed) = seal(&seal_key, &aad);
                open_document_dek_keyring(&crypto, ID, epoch, &name, &iv, &sealed, key).map(drop)
            }
        }
    }

    /// Opens a bridge as another client may have sealed it, without checking its keys.
    fn open_bridge(self, older: &KeyringEntry, newer: &KeyringEntry) -> Result<(), SyncError> {
        let (crypto, mut rng) = (PureRustBulkCrypto, TestRng(5));
        let (predecessor, successor) = ((older.epoch, &*older.name), (newer.epoch, &*newer.name));
        let (seal_key, aad) = match self {
            Self::Container => (
                newer.key.clone(),
                container_kek_predecessor_bridge_aad(ID, predecessor.1, successor.1),
            ),
            Self::Document => (
                derive_document_dek_artifact_seal_key(ID, newer.epoch, &newer.key, false).unwrap(),
                document_dek_predecessor_bridge_aad(ID, predecessor, successor),
            ),
        };
        let (iv, wrapped_key) =
            seal_with_fresh_iv(&crypto, &mut rng, &seal_key, &aad.unwrap(), &*older.key).unwrap();
        let bridge = SealedBridge {
            object_id: ID,
            predecessor,
            successor,
            iv_b64: &iv,
            wrapped_key_b64: &wrapped_key,
        };
        match self {
            Self::Container => {
                open_container_kek_predecessor_bridge(&crypto, &bridge, &newer.key).map(drop)
            }
            Self::Document => {
                open_document_dek_predecessor_bridge(&crypto, &bridge, &newer.key).map(drop)
            }
        }
    }

    fn seal_bridge(
        self,
        (from, from_name, from_key): (u32, &str, &[u8; 32]),
        (to, to_name, to_key): (u32, &str, &[u8; 32]),
    ) -> Result<(), SyncError> {
        let input = SealBridgeInput {
            object_id: ID,
            predecessor: EpochKey {
                epoch: from,
                name: from_name,
                key: from_key,
            },
            successor: EpochKey {
                epoch: to,
                name: to_name,
                key: to_key,
            },
        };
        let (crypto, mut rng) = (PureRustBulkCrypto, TestRng(5));
        match self {
            Self::Container => {
                seal_container_kek_predecessor_bridge(&crypto, &mut rng, &input).map(drop)
            }
            Self::Document => {
                seal_document_dek_predecessor_bridge(&crypto, &mut rng, &input).map(drop)
            }
        }
    }
}

fn container_keyring(name: String, iv: String, sealed: String) -> ContainerKekKeyringWire {
    ContainerKekKeyringWire {
        version: 1,
        sealing_suite: CONTAINER_KEK_KEYRING_SEAL_SUITE.to_owned(),
        container_id: ID.to_owned(),
        container_key_epoch_id: name,
        iv,
        sealed,
    }
}

fn assert_refuses(result: Result<(), SyncError>, reason: &str, case: &str) {
    let refusal = result.unwrap_err().to_string();
    assert!(refusal.contains(reason), "{case}: {refusal}");
}

fn code(result: Result<(), SyncError>) -> Option<KeyingVerificationCode> {
    match result {
        Ok(()) => None,
        Err(SyncError::Keying(refusal)) => refusal.verification_code(),
        Err(other) => panic!("not a keying refusal: {other:?}"),
    }
}

#[test]
fn keyrings_refuse_a_key_that_two_epochs_share() {
    for kind in Kind::BOTH {
        let keyring = |[first, second, newest]: [[u8; 32]; 3]| {
            let older = [kind.entry(1, first), kind.entry(2, second)];
            (kind.entry(3, newest), older)
        };
        let (newest, older) = keyring([A, B, C]);
        kind.seal_keyring(ID, &newest, &older).unwrap();
        kind.open_keyring(&newest, &older).unwrap();
        // Two older epochs share a key, or an older one shares the key that seals.
        for keys in [[A, A, C], [A, C, C], [C, B, C]] {
            let (newest, older) = keyring(keys);
            assert_eq!(
                code(kind.seal_keyring(ID, &newest, &older)),
                Some(KeyingVerificationCode::KeyEpochReuse),
                "{kind:?} {keys:?}"
            );
            let opened = kind.open_keyring(&newest, &older);
            assert_refuses(opened, "reuses key material", &format!("{kind:?} {keys:?}"));
        }
    }
}

#[test]
fn keyrings_are_sealed_only_with_one_right_entry_for_each_earlier_epoch() {
    use KeyingVerificationCode::{HashMismatch, InvalidShape};

    for kind in Kind::BOTH {
        let (first, second, newest) = (kind.entry(1, A), kind.entry(2, B), kind.entry(3, C));
        let named = |entry: &KeyringEntry, name: &str| KeyringEntry {
            name: name.to_owned(),
            ..entry.clone()
        };
        let seal = |newest: &KeyringEntry, entries: &[&KeyringEntry]| {
            let entries: Vec<_> = entries.iter().map(|entry| (*entry).clone()).collect();
            code(kind.seal_keyring(ID, newest, &entries))
        };
        assert_eq!(seal(&newest, &[&first, &second]), None, "{kind:?}");

        let older = [first.clone(), second.clone()];
        assert_eq!(
            code(kind.seal_keyring("", &newest, &older)),
            Some(InvalidShape)
        );
        assert_eq!(seal(&first, &[]), Some(InvalidShape), "{kind:?} epoch 1");
        assert_eq!(seal(&newest, &[&first]), Some(InvalidShape), "{kind:?}");
        // The length of the sealed keyring is checked too, but only after it is sealed.
        assert_refuses(
            kind.seal_keyring(ID, &newest, &older[..1]),
            "one entry for each earlier epoch",
            "one of two entries",
        );
        assert_eq!(seal(&newest, &[&second, &first]), Some(InvalidShape));

        let malformed = match kind {
            Kind::Container => InvalidShape,
            Kind::Document => HashMismatch,
        };
        let other = kind.name_of(2, &C);
        assert_eq!(
            seal(&named(&newest, &other), &[&first, &second]),
            Some(HashMismatch)
        );
        assert_eq!(
            seal(&newest, &[&first, &named(&second, &other)]),
            Some(HashMismatch)
        );
        assert_eq!(
            seal(&newest, &[&first, &named(&second, "x")]),
            Some(malformed)
        );
    }
}

#[test]
fn keyrings_open_only_with_their_key_and_to_the_keys_they_name() {
    for kind in Kind::BOTH {
        let case = format!("{kind:?}");
        let (first, second, newest) = (kind.entry(1, A), kind.entry(2, B), kind.entry(3, C));
        assert_refuses(kind.open_keyring(&first, &[]), "at least 2", &case);
        let other = KeyringEntry {
            name: kind.name_of(3, &B),
            ..newest.clone()
        };
        let older = [first.clone(), second.clone()];
        assert_refuses(
            kind.open_keyring(&other, &older),
            "not sealed by this key",
            &case,
        );
        let wrong = KeyringEntry {
            name: kind.name_of(2, &A),
            ..second
        };
        assert_refuses(
            kind.open_keyring(&newest, &[first, wrong]),
            "epoch 2 does not match its name",
            &case,
        );
    }
}

#[test]
fn container_keyrings_of_another_version_or_suite_do_not_open() {
    let newest = Kind::Container.entry(2, B);
    let older = [Kind::Container.entry(1, A)];
    let keyring = seal_container_kek_keyring(
        &PureRustBulkCrypto,
        &mut TestRng(5),
        ID,
        2,
        &newest.key,
        &newest.name,
        &older,
    )
    .unwrap();
    let open = |keyring: &ContainerKekKeyringWire| {
        open_container_kek_keyring(&PureRustBulkCrypto, keyring, 2, &newest.key).map(drop)
    };
    open(&keyring).unwrap();
    let mut version = keyring.clone();
    version.version = 2;
    let mut suite = keyring;
    suite.sealing_suite.push('x');
    for other in [version, suite] {
        assert_refuses(open(&other), "metadata is invalid", &format!("{other:?}"));
    }
}

#[test]
fn bridges_open_only_to_the_distinct_key_of_the_epoch_before() {
    for kind in Kind::BOTH {
        let case = format!("{kind:?}");
        let (first, second) = (kind.entry(1, A), kind.entry(2, B));
        let named = |entry: &KeyringEntry, name: &str| KeyringEntry {
            name: name.to_owned(),
            ..entry.clone()
        };
        kind.open_bridge(&first, &second).unwrap();
        for (older, newer) in [
            (&first, &kind.entry(3, B)),
            (&second, &second),
            (&named(&first, &second.name), &second),
        ] {
            assert_refuses(
                kind.open_bridge(older, newer),
                "invalid epochs or names",
                &case,
            );
        }
        let other = named(&second, &kind.name_of(2, &C));
        assert_refuses(
            kind.open_bridge(&first, &other),
            "not sealed by this key",
            &case,
        );
        let same_key = kind.entry(1, B);
        assert_refuses(
            kind.open_bridge(&same_key, &second),
            "reuses the key",
            &case,
        );
        let wrong = named(&first, &kind.name_of(1, &C));
        assert_refuses(
            kind.open_bridge(&wrong, &second),
            "does not match its name",
            &case,
        );
    }
}

#[test]
fn bridges_refuse_epochs_keys_and_names_that_do_not_belong_together() {
    for kind in Kind::BOTH {
        let seal = |from: u32, from_key: &[u8; 32], to: u32, to_key: &[u8; 32]| {
            let (from_name, to_name) = (kind.name_of(from, from_key), kind.name_of(to, to_key));
            code(kind.seal_bridge((from, &from_name, from_key), (to, &to_name, to_key)))
        };
        let max = kind.max_epoch();
        assert_eq!(seal(1, &A, 2, &B), None, "{kind:?}");
        assert_eq!(seal(max - 1, &A, max, &B), None, "{kind:?}");
        for (from, to) in [(1, 3), (2, 2), (2, 1), (max, max + 1)] {
            assert_eq!(
                seal(from, &A, to, &B),
                Some(KeyingVerificationCode::InvalidShape),
                "{kind:?} {from} to {to}"
            );
        }
        assert_eq!(
            seal(1, &A, 2, &A),
            Some(KeyingVerificationCode::KeyEpochReuse),
            "{kind:?}"
        );
        // The name of another key, first for the older epoch and then for the newer one.
        let (first, second) = (kind.name_of(1, &A), kind.name_of(2, &B));
        let (other_first, other_second) = (kind.name_of(1, &C), kind.name_of(2, &C));
        for (from_name, to_name) in [(&other_first, &second), (&first, &other_second)] {
            assert_eq!(
                code(kind.seal_bridge((1, from_name, &A), (2, to_name, &B))),
                Some(KeyingVerificationCode::HashMismatch),
                "{kind:?}"
            );
        }
        // Different keys under one name.
        assert_eq!(
            code(kind.seal_bridge((1, &first, &A), (2, &first, &B))),
            Some(KeyingVerificationCode::KeyEpochReuse),
            "{kind:?}"
        );
    }
}

#[test]
fn container_bridges_need_names_that_commit_to_a_key() {
    let kind = Kind::Container;
    let (first, second) = (kind.name_of(1, &A), kind.name_of(2, &B));
    for (from_name, to_name) in [("x", &*second), (&*first, "x")] {
        assert_eq!(
            code(kind.seal_bridge((1, from_name, &A), (2, to_name, &B))),
            Some(KeyingVerificationCode::InvalidShape)
        );
    }
}

#[test]
fn every_seal_takes_a_new_iv_from_the_generator() {
    let mut expected = TestRng(5);
    let mut rng = TestRng(5);
    let mut sealed_before = Vec::new();
    for _ in 0..3 {
        let mut iv = [0_u8; 12];
        expected.fill_bytes(&mut iv).unwrap();
        let sealed = seal_with_fresh_iv(&PureRustBulkCrypto, &mut rng, &A, b"aad", &B).unwrap();
        assert_eq!(sealed.0, encode_canonical_base64(&iv));
        assert!(!sealed_before.contains(&sealed));
        sealed_before.push(sealed);
    }
}
