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

#[test]
fn organization_roster_profile_system_slot_matches_typescript_derivation() {
    let derive =
        |org_id: &str| derive_organization_roster_profile_container_system_slot(org_id).unwrap();
    // Matches `packages/core/crates/tearleads-core/src/hash/tests.rs` vector for
    // `"00000000-0000-4000-8000-000000000001"`
    // (sha256 `243dfcfddfe8f07668113d86ecaea06b45e8a7aaa34ea4f4875c387dbd912b87`).
    assert_eq!(
        derive("00000000-0000-4000-8000-000000000001"),
        "sys_v1_JD38_d_o8HZoET2G7K6ga0Xop6qjTqT0h1w4fb2RK4c"
    );
    assert!(is_container_system_slot(&derive(
        "00000000-0000-4000-8000-000000000001"
    )));
    assert_ne!(derive("organization-1"), derive("organization-2"));
    assert_ne!(
        derive("organization-1"),
        derive_organization_metadata_container_system_slot("organization-1").unwrap()
    );
}
