#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Which names a group may carry, and who can read them from its policy.

use serde_json::{Value, json};
use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::hkdf_sha256;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use super::admin_group_commit_fixtures::{
    ADMINS, ALICE, BOB, CONTAINER, ORG, Organization, TEAM, no_caller_keys, request_of,
};
use crate::admin::group_commit::{GroupCommitChange, directory_group_policies};
use crate::admin::group_metadata::{
    GroupMetadataKey, GroupNameFailure, current_group_metadata_key, decrypt_group_metadata,
    encrypt_group_metadata, open_group_name,
};
use crate::admin::metadata_container::VerifiedMetadataContainer;
use crate::admin::policy_history::VerifiedPrincipalHistorySummary;
use crate::admin::policy_history_directory::GroupRole;
use crate::admin::policy_mutations::compute_authored_policy_head;
use crate::admin::policy_snapshot::load_cached_group_policy;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::test_support::TestRng;

const EPOCH: &str = "epoch-2";
const KEY: [u8; 32] = [0x42; 32];

const fn key() -> GroupMetadataKey<'static> {
    GroupMetadataKey {
        organization_id: ORG,
        container_id: CONTAINER,
        container_key_epoch_id: EPOCH,
        key_material: &KEY,
    }
}

fn seal(key: &GroupMetadataKey<'_>, group_id: &str, name: &str) -> String {
    encrypt_group_metadata(&PureRustBulkCrypto, &mut TestRng(101), key, group_id, name).unwrap()
}

fn open(key: &GroupMetadataKey<'_>, group_id: &str, payload: &str) -> Result<String, String> {
    decrypt_group_metadata(&PureRustBulkCrypto, key, group_id, payload)
        .map_err(|err| err.to_string())
}

/// `payload` with `change` made to its fields.
fn edited(payload: &str, change: impl FnOnce(&mut Value)) -> String {
    let mut fields = serde_json::from_slice(&decode_canonical_base64(payload).unwrap()).unwrap();
    change(&mut fields);
    encode_canonical_base64(fields.to_string().as_bytes())
}

#[test]
fn a_name_that_typescript_sealed_opens() {
    // Generated live via `packages/crypto/src/organization/groupMetadata.ts::encryptGroupMetadata`.
    const TS_GOLDEN_PAYLOAD: &str = "eyJmb3JtYXQiOiJncm91cC1tZXRhZGF0YS12MSIsIm9yZ2FuaXphdGlvbklkIjoib3JnLWdvbGRlbi0xIiwiZ3JvdXBJZCI6IjExMTExMTExLTIyMjItNDMzMy04NDQ0LTU1NTU1NTU1NTU1NSIsImNvbnRhaW5lcklkIjoiY3RyLXJvb3QtMSIsImNvbnRhaW5lcktleUVwb2NoSWQiOiJlcG9jaC0xIiwiaXYiOiJ4UzZIK0x0QVZacXJzTzlqIiwiY2lwaGVydGV4dCI6Iml6UnRCVGNMbENPdmRRWmc0c0I0S2ZqenhmQVgrZEQ4bG4xVFV2Rk9GSlZKS1E9PSJ9";
    let key = GroupMetadataKey {
        organization_id: "org-golden-1",
        container_id: "ctr-root-1",
        container_key_epoch_id: "epoch-1",
        key_material: &KEY,
    };
    assert_eq!(
        open(
            &key,
            "11111111-2222-4333-8444-555555555555",
            TS_GOLDEN_PAYLOAD
        )
        .unwrap(),
        "Medical"
    );
}

#[test]
fn a_name_is_trimmed_and_checked_as_in_javascript() {
    for (name, kept) in [
        ("  Family Care  ", "Family Care"),
        ("\u{FEFF}Family\u{FEFF}", "Family"),
        ("\u{3000}Family\n", "Family"),
    ] {
        let payload = seal(&key(), TEAM, name);
        assert!(!payload.contains("Family"));
        assert_eq!(open(&key(), TEAM, &payload).unwrap(), kept);
    }
    for name in [
        "",
        "   ",
        "\u{FEFF}",
        "\u{85}Family",
        "Line\nBreak",
        "Zero\u{200B}Width",
        "Bidi\u{202E}X",
        "Tag\u{E0041}",
    ] {
        let refused =
            encrypt_group_metadata(&PureRustBulkCrypto, &mut TestRng(101), &key(), TEAM, name)
                .unwrap_err()
                .to_string();
        assert!(
            refused.contains("Group names must be"),
            "{name:?}: {refused}"
        );
    }
}

/// Seals `metadata` as it is, as a client that skips the checks could.
fn seal_unchecked(metadata: &Value) -> String {
    let context = json!(["tearleads.group-metadata.v1", ORG, TEAM, CONTAINER, EPOCH,]).to_string();
    let dek = hkdf_sha256(&KEY, &[], context.as_bytes(), 32).unwrap();
    let iv = [7; 12];
    let sealed = PureRustBulkCrypto
        .aes_256_gcm_seal(
            &dek,
            &iv,
            context.as_bytes(),
            metadata.to_string().as_bytes(),
        )
        .unwrap();
    edited(&seal(&key(), TEAM, "Family"), |fields| {
        fields["iv"] = json!(encode_canonical_base64(&iv));
        fields["ciphertext"] = json!(encode_canonical_base64(&sealed));
    })
}

#[test]
fn a_sealed_name_is_checked_again_when_it_opens() {
    let opened = |metadata| open(&key(), TEAM, &seal_unchecked(&metadata));
    assert_eq!(opened(json!({ "name": "Family" })).unwrap(), "Family");
    for metadata in [
        json!({ "name": " " }),
        json!({ "name": "Bidi\u{202E}X" }),
        json!({ "name": 7 }),
        json!({}),
    ] {
        let refused = opened(metadata.clone()).unwrap_err();
        assert!(
            refused.contains("Group names must be"),
            "{metadata}: {refused}"
        );
    }
}

#[test]
fn a_name_is_sealed_for_one_group_and_one_key() {
    let payload = seal(&key(), TEAM, "Family");
    let scope = "Group metadata scope does not match its signed group";
    for other in [
        GroupMetadataKey {
            organization_id: "other-org",
            ..key()
        },
        GroupMetadataKey {
            container_id: "other-container",
            ..key()
        },
        GroupMetadataKey {
            container_key_epoch_id: "epoch-1",
            ..key()
        },
    ] {
        assert!(open(&other, TEAM, &payload).unwrap_err().contains(scope));
    }
    assert!(
        open(&key(), "other-group", &payload)
            .unwrap_err()
            .contains(scope)
    );
    // The scope is sealed too, so rewriting the readable copy gains nothing.
    let moved = edited(&payload, |fields| fields["groupId"] = json!("other-group"));
    assert!(
        open(&key(), "other-group", &moved)
            .unwrap_err()
            .contains("decryption failed")
    );
    let wrong = GroupMetadataKey {
        key_material: &[0x99; 32],
        ..key()
    };
    assert!(
        open(&wrong, TEAM, &payload)
            .unwrap_err()
            .contains("decryption failed")
    );
    let unscoped = GroupMetadataKey {
        organization_id: "",
        ..key()
    };
    assert!(
        encrypt_group_metadata(
            &PureRustBulkCrypto,
            &mut TestRng(1),
            &unscoped,
            TEAM,
            "Family"
        )
        .is_err()
    );
}

#[test]
fn a_malformed_payload_is_refused() {
    let payload = seal(&key(), TEAM, "Family");
    let malformed = "Encrypted group metadata is invalid";
    for broken in [
        "not base64".to_owned(),
        encode_canonical_base64(b"[]"),
        edited(&payload, |fields| fields["format"] = json!("v2")),
        edited(&payload, |fields| fields["name"] = json!("Family")),
        edited(&payload, |fields| fields["iv"] = json!("AAAA")),
        edited(&payload, |fields| fields["ciphertext"] = json!("AAAA")),
        edited(&payload, |fields| fields["containerId"] = json!("")),
        edited(&payload, |fields| fields["role"] = json!("admins")),
    ] {
        let refused = open(&key(), TEAM, &broken).unwrap_err();
        assert!(refused.contains(malformed), "{refused}");
    }
    let builtin = encode_canonical_base64(br#"{"format":"group-metadata-v1","role":"admins"}"#);
    assert!(open(&key(), TEAM, &builtin).is_err());
}

fn keks(epochs: &[(&str, [u8; 32])]) -> StringMap<Zeroizing<[u8; 32]>> {
    let mut keks = StringMap::new();
    for (epoch_id, kek) in epochs {
        let _ = keks.insert((*epoch_id).to_owned(), Zeroizing::new(*kek));
    }
    keks
}

/// The policy of Team, created with `payload_ciphertext` as its metadata.
fn team_policy(payload_ciphertext: String) -> VerifiedPrincipalHistorySummary {
    let mut org = Organization::new();
    let commit = org
        .author(
            "create",
            TEAM,
            &GroupCommitChange::Create { payload_ciphertext },
        )
        .unwrap();
    org.apply(&commit);
    let policy = &request_of(&commit)["initialGroupPolicy"];
    let head = compute_authored_policy_head(policy).unwrap();
    load_cached_group_policy(&mut org.storage, TEAM, &head.state_hash).unwrap()
}

/// Asserts that `opened` failed for good, because the name is another group's.
fn assert_out_of_scope(opened: Result<String, GroupNameFailure>, case: &str) {
    let Err(GroupNameFailure::Unreadable(refused)) = opened else {
        panic!("{case}: {opened:?}");
    };
    let refused = refused.to_string();
    assert!(
        refused.contains("scope does not match"),
        "{case}: {refused}"
    );
}

#[test]
fn the_name_in_a_policy_opens_with_the_key_it_was_sealed_under() {
    let policy = team_policy(seal(&key(), TEAM, "Family"));
    let open = |organization_id: &str, keks: &StringMap<_>| {
        open_group_name(
            &PureRustBulkCrypto,
            &policy,
            organization_id,
            GroupRole::Custom,
            |container_id| {
                assert_eq!(container_id, CONTAINER);
                Ok(keks.clone())
            },
        )
    };
    // The container's key has moved on since; its readers hold both.
    let held = keks(&[(EPOCH, KEY), ("epoch-3", [7; 32])]);
    assert_eq!(open(ORG, &held).unwrap(), "Family");
    // A key of the right epoch, but not the one that the name was sealed under.
    assert!(matches!(
        open(ORG, &keks(&[(EPOCH, [0x99; 32])])),
        Err(GroupNameFailure::Unreadable(SyncError::Crypto(_)))
    ));

    assert!(matches!(
        open(ORG, &keks(&[("epoch-3", [7; 32])])),
        Err(GroupNameFailure::Missing(
            SyncError::ContainerKekTargetUnreachable { .. }
        ))
    ));
    assert_out_of_scope(open("other-org", &held), "another organization");
    let copied = team_policy(seal(&key(), "other-group", "Family"));
    let custom = GroupRole::Custom;
    let opened = open_group_name(&PureRustBulkCrypto, &copied, ORG, custom, |_| {
        Ok(held.clone())
    });
    assert_out_of_scope(opened, "another group");
    // Whoever cannot ask for the key may be able to later.
    let offline = open_group_name(&PureRustBulkCrypto, &policy, ORG, custom, |_| {
        Err(SyncError::Protocol("no answer".to_owned()))
    });
    assert!(matches!(
        offline,
        Err(GroupNameFailure::Missing(SyncError::Protocol(_)))
    ));
}

#[test]
fn a_builtin_group_is_named_by_its_verified_role() {
    for (role_str, expected_role, name) in [
        ("admins", GroupRole::Admins, "Admins"),
        ("members", GroupRole::Members, "Members"),
    ] {
        let payload = json!({ "format": "group-metadata-v1", "role": role_str }).to_string();
        let policy = team_policy(encode_canonical_base64(payload.as_bytes()));
        let opened = open_group_name(&PureRustBulkCrypto, &policy, ORG, expected_role, |_| {
            panic!("a built-in group's name needs no key")
        });
        assert_eq!(opened.unwrap(), name);

        for wrong_role in [GroupRole::Custom, GroupRole::Admins, GroupRole::Members]
            .into_iter()
            .filter(|&candidate| candidate != expected_role)
        {
            let opened = open_group_name(&PureRustBulkCrypto, &policy, ORG, wrong_role, |_| {
                panic!("mismatched role must fail before opening container keys")
            });
            assert_out_of_scope(opened, &format!("{role_str} as {wrong_role:?}"));
        }
    }

    let sealed = team_policy(seal(&key(), TEAM, "Family"));
    for builtin_role in [GroupRole::Admins, GroupRole::Members] {
        let opened = open_group_name(&PureRustBulkCrypto, &sealed, ORG, builtin_role, |_| {
            panic!("a built-in group must reject sealed custom metadata")
        });
        assert_out_of_scope(opened, &format!("sealed as {builtin_role:?}"));
    }
}

#[test]
fn new_names_use_the_current_key_of_the_last_container() {
    let projection = VerifiedMetadataContainer::from_test_value(json!({ "containerKeks": [
        { "containerId": "root", "containerKeyEpochId": "epoch-1" },
        { "containerId": CONTAINER, "containerKeyEpochId": EPOCH },
    ] }));
    let held = keks(&[("epoch-1", [1; 32]), (EPOCH, KEY)]);
    let current = current_group_metadata_key(ORG, &projection, &held).unwrap();
    assert_eq!(current.container_id, CONTAINER);
    assert_eq!(current.container_key_epoch_id, EPOCH);
    assert_eq!(current.key_material, &KEY);

    let empty = VerifiedMetadataContainer::from_test_value(json!({ "containerKeks": [] }));
    let blank = VerifiedMetadataContainer::from_test_value(json!({}));
    for (projection, held) in [
        (&projection, &keks(&[("epoch-1", [1; 32])])),
        (&empty, &held),
        (&blank, &held),
    ] {
        assert!(
            current_group_metadata_key(ORG, projection, held)
                .unwrap_err()
                .to_string()
                .contains("container key is unavailable")
        );
    }
}

/// Earlier states of the container carry the signatures of admins who have since left.
#[test]
fn the_directory_knows_the_admins_who_have_left() {
    let mut org = Organization::new();
    let administrators = |org: &mut Organization| {
        directory_group_policies(
            &mut org.storage,
            ORG,
            &org.state_hash,
            &mut no_caller_keys(),
        )
        .unwrap()
        .administrators
    };
    assert!(!administrators(&mut org).contains(BOB));
    let removal = GroupCommitChange::RemoveUser {
        user_id: BOB.to_owned(),
    };
    for change in [org.bob.addition(), removal] {
        let commit = org.author("admins", ADMINS, &change).unwrap();
        org.apply(&commit);
        let known = administrators(&mut org);
        assert!(known.contains(BOB) && known.contains(ALICE));
    }
}
