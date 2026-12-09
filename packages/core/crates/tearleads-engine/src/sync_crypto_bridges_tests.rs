#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use crate::blobs::PureRustBulkCrypto;
use crate::sync::crypto_dek::{
    DocumentDekPredecessorBridgeInput, open_document_dek_keyring,
    open_document_dek_predecessor_bridge,
};
use crate::sync::crypto_kek::{
    ContainerKekPredecessorBridgeInput, open_container_kek_predecessor_bridge,
};

const TS_KEK_EPOCH_ID_1: &str = "tearleads.container-kek.v2.sha256:bcf9a8460c9567185ed0690f9884235d192c06f83436143c719932ac3327af04";
const TS_KEK_EPOCH_ID_2: &str = "tearleads.container-kek.v2.sha256:a03fb67604f91350d05d6a34ac6f46317744c31f83bc70a44deba28a53dc5096";

#[test]
fn container_kek_predecessor_bridge_matches_ts_kat_and_verifies_material_id() {
    let crypto = PureRustBulkCrypto;
    let kek1 = [0x33_u8; 32];
    let kek2 = [0x44_u8; 32];
    let input = ContainerKekPredecessorBridgeInput {
        container_id: "ctr-kat-1",
        predecessor_key_epoch: 1,
        predecessor_epoch_id: TS_KEK_EPOCH_ID_1,
        successor_key_epoch: 2,
        successor_epoch_id: TS_KEK_EPOCH_ID_2,
        iv_b64: "ZIVLtujIFitIO6t+",
        wrapped_key_b64: "42Xbah0iX4ivjrKECa9N7T80YENMcTMpuxNnzmXV6NRp/i7vE1qk01T3dO4BxgN3",
    };
    let opened = open_container_kek_predecessor_bridge(&crypto, &input, &kek2).unwrap();
    assert_eq!(*opened, kek1);

    // Wrong successor KEK must refuse successor material-ID check / AEAD open.
    assert!(open_container_kek_predecessor_bridge(&crypto, &input, &[0x99_u8; 32]).is_err());

    // Non-consecutive epochs must refuse.
    let bad_gap = ContainerKekPredecessorBridgeInput {
        successor_key_epoch: 3,
        ..input
    };
    assert!(open_container_kek_predecessor_bridge(&crypto, &bad_gap, &kek2).is_err());

    // Wrong predecessor_key_epoch (with shifted successor_key_epoch) fails material-ID check.
    let bad_epoch = ContainerKekPredecessorBridgeInput {
        predecessor_key_epoch: 2,
        successor_key_epoch: 3,
        ..input
    };
    assert!(open_container_kek_predecessor_bridge(&crypto, &bad_epoch, &kek2).is_err());

    // Identical predecessor & successor epoch IDs must refuse.
    let same_id = ContainerKekPredecessorBridgeInput {
        predecessor_epoch_id: TS_KEK_EPOCH_ID_2,
        ..input
    };
    assert!(open_container_kek_predecessor_bridge(&crypto, &same_id, &kek2).is_err());
}

#[test]
fn document_dek_keyring_and_predecessor_bridge_match_ts_kat_and_refuse_tampering() {
    const COMM1: &str = "d0f177b1cb9322a62bee45d32164b13b3bb81a73a75749e0cb69670ebcfc8777";
    const COMM2: &str = "38d47c0bba4543521700d7fe79e574cd46b3b5b532e4b3e1861ccf7cd7a139e5";
    const COMM3: &str = "4f114199efb095b785aad8e03eb4225c6311e90e19e996f358cf5c50feb1c299";
    const KR_IV: &str = "rTWqCg8p6qZ9ClR9";
    const KR_SEALED: &str = "2eWG2+wWSYWbDxCUIrBDRsvUlBig8xt3Uqh9Lkb+4uBluV77pbeqh7RDUD6WyuwbzleeQjyGQF2KSioc/5JDvjdP/Akb13QynHy8Q+z2W6arw7HMu0QUYR3JPSR8uZ5O3PDqqWk8LQnMS+c/QWa6THIsBG8LRJoCoMTbZGUceWGJFeanP0DldG5Dpe1nceneaoYvaqzJKDw=";
    const BR_IV: &str = "wuSbI2O5E06vxxrk";
    const BR_WRAPPED: &str = "VeNYpQwkzPvEZKhQ4dF8KCfvQ8jHEO+8Ljf4SuYkc62jxOomaTkm0oD/1viZlWDd";

    let crypto = PureRustBulkCrypto;
    let dek1 = [0x61_u8; 32];
    let dek2 = [0x62_u8; 32];
    let dek3 = [0x63_u8; 32];

    let opened_kr =
        open_document_dek_keyring(&crypto, "doc-kat-1", 3, COMM3, KR_IV, KR_SEALED, &dek3).unwrap();
    assert_eq!(opened_kr.len(), 2);
    assert_eq!(opened_kr[0].content_key_epoch, 1);
    assert_eq!(opened_kr[0].content_key_commitment, COMM1);
    assert_eq!(*opened_kr[0].key_material, dek1);
    assert_eq!(opened_kr[1].content_key_epoch, 2);
    assert_eq!(opened_kr[1].content_key_commitment, COMM2);
    assert_eq!(*opened_kr[1].key_material, dek2);

    assert!(
        open_document_dek_keyring(&crypto, "doc-kat-1", 3, COMM2, KR_IV, KR_SEALED, &dek3).is_err()
    );
    assert!(
        open_document_dek_keyring(&crypto, "doc-kat-1", 3, COMM3, KR_IV, KR_SEALED, &dek2).is_err()
    );
    assert!(
        open_document_dek_keyring(&crypto, "doc-kat-1", 1, COMM3, KR_IV, KR_SEALED, &dek3).is_err()
    );

    let bridge = DocumentDekPredecessorBridgeInput {
        document_id: "doc-kat-1",
        predecessor_epoch: 2,
        predecessor_commitment: COMM2,
        successor_epoch: 3,
        successor_commitment: COMM3,
        iv_b64: BR_IV,
        wrapped_key_b64: BR_WRAPPED,
    };
    let unwrapped_dek2 = open_document_dek_predecessor_bridge(&crypto, &bridge, &dek3).unwrap();
    assert_eq!(*unwrapped_dek2, dek2);

    assert!(open_document_dek_predecessor_bridge(&crypto, &bridge, &dek1).is_err());
    let bad_gap = DocumentDekPredecessorBridgeInput {
        predecessor_epoch: 1,
        ..bridge
    };
    assert!(open_document_dek_predecessor_bridge(&crypto, &bad_gap, &dek3).is_err());
    let bad_comm = DocumentDekPredecessorBridgeInput {
        predecessor_commitment: COMM1,
        ..bridge
    };
    assert!(open_document_dek_predecessor_bridge(&crypto, &bad_comm, &dek3).is_err());
}
