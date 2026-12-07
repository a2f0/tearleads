use super::*;
use crate::encode_lower_hex;
use crate::keying::vectors::replay;

#[test]
fn the_pairing_commitment_answers_as_the_typescript_did() {
    let ran = replay(
        include_str!("../vectors/device/pairing_commitment.jsonl"),
        |operation, args| {
            assert_eq!(operation, "devicePairingCommitment");
            device_pairing_commitment(args.value("pairing"))
                .map(|digest| encode_lower_hex(&digest).into())
        },
    );
    assert!(ran > 90, "{ran} vectors ran");
}
