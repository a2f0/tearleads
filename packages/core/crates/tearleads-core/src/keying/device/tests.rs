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

#[test]
fn a_canonical_spelling_is_judged_as_decoding_it_judges() {
    use super::fields::is_canonical_base64_of_length;
    use crate::keying::base64::decode_canonical_base64_of_length;

    // Every spelling of up to four characters over an alphabet that has a
    // character of each kind the judgment tells apart, at every length.
    let alphabet = [
        "A", "B", "Q", "g", "w", "E", "8", "+", "/", "=", "-", " ", "\u{e9}",
    ];
    let mut spellings = vec![String::new()];
    for _ in 0..4 {
        let longer: Vec<String> = spellings
            .iter()
            .flat_map(|spelling| alphabet.iter().map(move |next| format!("{spelling}{next}")))
            .collect();
        spellings.extend(longer);
    }
    spellings.sort();
    spellings.dedup();
    for spelling in &spellings {
        for prefix in ["", "AAAA"] {
            let text = format!("{prefix}{spelling}");
            for bytes in 0..=7 {
                assert_eq!(
                    is_canonical_base64_of_length(&text, bytes),
                    decode_canonical_base64_of_length(&text, bytes).is_some(),
                    "{text:?} as {bytes} bytes"
                );
            }
        }
    }
}
