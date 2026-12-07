use super::*;
use crate::encode_lower_hex;
use crate::keying::vectors::replay;

#[test]
fn the_nonce_domain_hash_answers_as_the_typescript_did() {
    let ran = replay(
        include_str!("../vectors/document/content_record_nonce_domain.jsonl"),
        |operation, args| {
            assert_eq!(operation, "contentRecordNonceDomainHash");
            content_record_nonce_domain_hash(args.value("domain"))
                .map(|digest| encode_lower_hex(&digest).into())
        },
    );
    assert!(ran > 150, "{ran} vectors ran");
}
