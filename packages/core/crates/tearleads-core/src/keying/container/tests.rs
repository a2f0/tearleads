use super::*;
use crate::encode_lower_hex;
use crate::keying::vectors::replay;

#[test]
fn the_structural_hash_answers_as_the_typescript_did() {
    let ran = replay(
        include_str!("../vectors/container/access_structural.jsonl"),
        |operation, args| {
            assert_eq!(operation, "containerAccessStructuralHash");
            container_access_structural_hash(args.value("structural"))
                .map(|digest| encode_lower_hex(&digest).into())
        },
    );
    assert!(ran > 100, "{ran} vectors ran");
}
