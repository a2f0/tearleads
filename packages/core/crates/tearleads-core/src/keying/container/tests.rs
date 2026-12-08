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

#[test]
fn organization_metadata_system_slot_matches_typescript_derivation() {
    let derive = |org_id: &str| derive_organization_metadata_container_system_slot(org_id).unwrap();
    assert_eq!(
        derive("organization-1"),
        "sys_v1__uguj80DUwV1FCfIoLQFvqi57g6UYDRKAehbUaKU7mY"
    );
    assert_eq!(
        derive("org-1"),
        "sys_v1_n3LIgDam1oXvSscgjdG95AavaMBDJn3Ajp0dCi1DkIo"
    );
    assert_eq!(
        derive("org-日本語-🔐"),
        "sys_v1_NyMvLRmflZ5fIgC0ftGalwUrmizMbo5kxEexScrRQQA"
    );
    assert!(is_container_system_slot(&derive("organization-1")));
    assert_ne!(derive("organization-1"), derive("organization-2"));
}
