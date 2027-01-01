//! What the keyrings and bridges of containers and documents both refuse.

#![allow(clippy::unwrap_used, clippy::panic)]

use tearleads_client::ports::RngPort;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::limits::{MAX_CONTAINER_KEY_EPOCH, MAX_DOCUMENT_CONTENT_KEY_EPOCH};
use zeroize::Zeroizing;

use super::crypto_dek::{
    derive_document_content_key_commitment, derive_document_dek_artifact_seal_key,
    document_dek_keyring_aad, open_document_dek_keyring,
};
use super::crypto_dek_seal::{
    DocumentDekKeyringEntryInput, seal_document_dek_keyring, seal_document_dek_predecessor_bridge,
};
use super::crypto_kek::{
    CONTAINER_KEK_KEYRING_SEAL_SUITE, CONTAINER_KEK_MATERIAL_ID_PREFIX, ContainerKekKeyringWire,
    compute_container_kek_material_id, container_kek_keyring_aad, open_container_kek_keyring,
};
use super::crypto_kek_seal::{
    ContainerKekKeyringEntryInput, seal_container_kek_keyring,
    seal_container_kek_predecessor_bridge,
};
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

    /// Seals the keys of epochs 1 and 2 under the key of epoch 3.
    fn seal_keyring(self, [first, second, newest]: [[u8; 32]; 3]) -> Result<(), SyncError> {
        let (crypto, mut rng, name) = (PureRustBulkCrypto, TestRng(5), self.name_of(3, &newest));
        let older = [(1, first), (2, second)];
        match self {
            Self::Container => {
                let entries = older.map(|(epoch, key)| ContainerKekKeyringEntryInput {
                    container_key_epoch_id: self.name_of(epoch, &key),
                    key_material: Zeroizing::new(key),
                });
                seal_container_kek_keyring(&crypto, &mut rng, ID, 3, &newest, &name, &entries)
                    .map(drop)
            }
            Self::Document => {
                let entries = older.map(|(epoch, key)| DocumentDekKeyringEntryInput {
                    content_key_epoch: epoch,
                    content_key_commitment: self.name_of(epoch, &key),
                    key_material: Zeroizing::new(key),
                });
                seal_document_dek_keyring(&crypto, &mut rng, ID, 3, &name, &newest, &entries)
                    .map(drop)
            }
        }
    }

    /// Opens such a keyring as another client may have sealed it, without checking its keys.
    fn open_keyring(self, [first, second, newest]: [[u8; 32]; 3]) -> Result<(), SyncError> {
        let (crypto, mut rng, name) = (PureRustBulkCrypto, TestRng(5), self.name_of(3, &newest));
        let mut plaintext = KeyringPlaintext::for_entries(2).unwrap();
        for (epoch, key) in [(1, first), (2, second)] {
            let digest = self.name_of(epoch, &key);
            let digest = digest.trim_start_matches(CONTAINER_KEK_MATERIAL_ID_PREFIX);
            plaintext.push(&decode_sha256_hex(digest).unwrap(), &key);
        }
        let mut seal = |key: &[u8; 32], aad: &[u8]| {
            seal_with_fresh_iv(&crypto, &mut rng, key, aad, plaintext.as_bytes()).unwrap()
        };
        match self {
            Self::Container => {
                let (iv, sealed) = seal(&newest, &container_kek_keyring_aad(ID, &name).unwrap());
                let keyring = ContainerKekKeyringWire {
                    version: 1,
                    sealing_suite: CONTAINER_KEK_KEYRING_SEAL_SUITE.to_owned(),
                    container_id: ID.to_owned(),
                    container_key_epoch_id: name,
                    iv,
                    sealed,
                };
                open_container_kek_keyring(&crypto, &keyring, 3, &newest).map(drop)
            }
            Self::Document => {
                let key = derive_document_dek_artifact_seal_key(ID, 3, &newest, true).unwrap();
                let (iv, sealed) = seal(&key, &document_dek_keyring_aad(ID, 3, &name).unwrap());
                open_document_dek_keyring(&crypto, ID, 3, &name, &iv, &sealed, &newest).map(drop)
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
        assert_eq!(code(kind.seal_keyring([A, B, C])), None, "{kind:?}");
        kind.open_keyring([A, B, C]).unwrap();
        // Two older epochs share a key, or an older one shares the key that seals.
        for keys in [[A, A, C], [A, C, C], [C, B, C]] {
            assert_eq!(
                code(kind.seal_keyring(keys)),
                Some(KeyingVerificationCode::KeyEpochReuse),
                "{kind:?} {keys:?}"
            );
            let refusal = kind.open_keyring(keys).unwrap_err().to_string();
            assert!(
                refusal.contains("reuses key material"),
                "{kind:?} {refusal}"
            );
        }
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
