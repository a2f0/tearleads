use crate::encode_lower_hex;
use crate::keying::base64::{decode_canonical_base64, decode_canonical_base64_of_length};
use crate::keying::vectors::replay;
use crate::keying::{Draft, decode_canonical_signature, is_canonical_signed_at};

fn hex_or_null<'t>(bytes: Option<Vec<u8>>) -> Draft<'t> {
    bytes.map(|bytes| encode_lower_hex(&bytes)).into()
}

#[test]
fn encodings_answer_as_the_typescript_does() {
    let ran = replay(
        include_str!("../vectors/foundation/encodings.jsonl"),
        |operation, args| {
            let text = args.text("text");
            Ok(match operation {
                "decodeCanonicalBase64" if args.value("bytes").is_undefined() => {
                    hex_or_null(decode_canonical_base64(text))
                }
                "decodeCanonicalBase64" => {
                    hex_or_null(decode_canonical_base64_of_length(text, args.count("bytes")))
                }
                "isCanonicalBase64OfLength" => {
                    decode_canonical_base64_of_length(text, args.count("bytes"))
                        .is_some()
                        .into()
                }
                "decodeCanonicalSignature" => hex_or_null(decode_canonical_signature(text)),
                "isCanonicalSignedAt" => is_canonical_signed_at(text).into(),
                other => panic!("no encoding operation {other}"),
            })
        },
    );
    assert!(ran > 90, "{ran} encoding vectors ran");
}
