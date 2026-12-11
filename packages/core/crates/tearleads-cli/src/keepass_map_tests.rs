use std::collections::BTreeMap;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use tearleads_core::keying::base64::encode_canonical_base64;

use crate::error::CliError;
use crate::keepass::file_io::{check_keepass_target, write_keepass_file};
use crate::keepass::passcode_map::{
    ExportFolderNode, ExportPasscodeDocument, PasscodeEntryResult, build_keepass_export_tree,
    entry_from_passcode, keepass_uuid_from_tearleads_id, passcode_from_entry,
};
use crate::keepass::{KeepassCustomField, KeepassEntry};
use crate::secrets::documents::{
    PASSCODE_ATTRIBUTE_NAME_FIELD, PASSCODE_ATTRIBUTE_PROTECTED,
    PASSCODE_ATTRIBUTE_PROTECTED_FIELD, PASSCODE_ATTRIBUTE_VALUE_FIELD, PASSCODE_DOCUMENT_KIND,
};
use crate::test_support::TempDirGuard;

#[test]
fn passcode_mapping_and_validation() {
    let entry = KeepassEntry {
        id: encode_canonical_base64(&[0x22_u8; 16]),
        title: "Bank".to_owned(),
        username: "bob".to_owned(),
        password: "pw!".to_owned(),
        url: "https://bank.example".to_owned(),
        notes: "pin 1234".to_owned(),
        tags: vec!["finance".to_owned()],
        expires_at: Some("2028-06-30T14:00:00.000Z".to_owned()),
        created_at: Some("2026-04-01T12:00:00.000Z".to_owned()),
        modified_at: None,
        custom_fields: vec![
            KeepassCustomField {
                name: "otp".to_owned(),
                value: "otpauth://totp/Bank:bob?secret=AAAA".to_owned(),
                protected: true,
            },
            KeepassCustomField {
                name: "Account".to_owned(),
                value: "999".to_owned(),
                protected: false,
            },
        ],
        attachments: Vec::new(),
        history_count: 0,
    };
    let spec = passcode_from_entry("ctr-1", &entry);
    assert_eq!(spec.kind, PASSCODE_DOCUMENT_KIND);
    assert_eq!(
        spec.fields.get("otp").map(String::as_str),
        Some("otpauth://totp/Bank:bob?secret=AAAA")
    );
    assert_eq!(
        spec.fields.get("expirationDate").map(String::as_str),
        Some("2028-06-30")
    );

    let mapped = entry_from_passcode(&ExportPasscodeDocument {
        document_id: Some("11111111-2222-4333-8444-555555555555".to_owned()),
        kind: spec.kind.clone(),
        title: "Bank".to_owned(),
        fields: spec.fields.clone(),
        rows: spec.rows.clone(),
        attachment_count: 1,
    });
    assert!(matches!(
        mapped,
        PasscodeEntryResult::Entry(ref e) if e.id.as_deref() == Some(&entry.id)
    ));

    // Invalid expiry date and invalid protected flag produce Unwritable.
    let bad_date = entry_from_passcode(&ExportPasscodeDocument {
        document_id: None,
        kind: PASSCODE_DOCUMENT_KIND.to_owned(),
        title: "Broken".to_owned(),
        fields: BTreeMap::from([("expirationDate".to_owned(), "2026-02-30".to_owned())]),
        rows: Vec::new(),
        attachment_count: 0,
    });
    assert!(matches!(bad_date, PasscodeEntryResult::Unwritable(_)));

    let bad_prot = entry_from_passcode(&ExportPasscodeDocument {
        document_id: None,
        kind: PASSCODE_DOCUMENT_KIND.to_owned(),
        title: "BrokenFlag".to_owned(),
        fields: BTreeMap::new(),
        rows: vec![BTreeMap::from([
            (PASSCODE_ATTRIBUTE_NAME_FIELD.to_owned(), "PIN".to_owned()),
            (PASSCODE_ATTRIBUTE_VALUE_FIELD.to_owned(), "1234".to_owned()),
            (
                PASSCODE_ATTRIBUTE_PROTECTED_FIELD.to_owned(),
                "maybe".to_owned(),
            ),
        ])],
        attachment_count: 0,
    });
    assert!(matches!(bad_prot, PasscodeEntryResult::Unwritable(_)));
}

#[test]
fn keepass_export_tree_builder_and_safe_0600_kdbx_file_io() -> Result<(), CliError> {
    // Tree builder counts non-passcodes and preserves deterministic UUIDs.
    let tree = build_keepass_export_tree(
        &[ExportFolderNode {
            id: "11111111-2222-4333-8444-555555555555".to_owned(),
            parent_id: None,
            name: "Vault".to_owned(),
        }],
        &BTreeMap::from([(
            "11111111-2222-4333-8444-555555555555".to_owned(),
            vec![
                ExportPasscodeDocument {
                    document_id: Some("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".to_owned()),
                    kind: PASSCODE_DOCUMENT_KIND.to_owned(),
                    title: "Ok".to_owned(),
                    fields: BTreeMap::new(),
                    rows: vec![BTreeMap::from([
                        (
                            PASSCODE_ATTRIBUTE_NAME_FIELD.to_owned(),
                            "Secret".to_owned(),
                        ),
                        (PASSCODE_ATTRIBUTE_VALUE_FIELD.to_owned(), "val".to_owned()),
                        (
                            PASSCODE_ATTRIBUTE_PROTECTED_FIELD.to_owned(),
                            PASSCODE_ATTRIBUTE_PROTECTED.to_owned(),
                        ),
                    ])],
                    attachment_count: 2,
                },
                ExportPasscodeDocument {
                    document_id: None,
                    kind: "note".to_owned(),
                    title: "Ignored".to_owned(),
                    fields: BTreeMap::new(),
                    rows: Vec::new(),
                    attachment_count: 0,
                },
            ],
        )]),
    )
    .ok_or_else(|| CliError::Runtime("empty export tree".to_owned()))?;
    assert_eq!(tree.counts.passcodes, 1);
    assert_eq!(tree.counts.not_passcodes, 1);
    assert_eq!(tree.counts.attachments, 2);
    assert_eq!(
        tree.root.id,
        keepass_uuid_from_tearleads_id(Some("11111111-2222-4333-8444-555555555555"))
    );

    // Safe 0600 file writer refuses existing files.
    let tmp = TempDirGuard::new("kdbx-io")?;
    let out = tmp.path().join("vault.kdbx");
    check_keepass_target(&out)?;
    write_keepass_file(&out, b"kdbx-payload")?;
    assert_eq!(fs::read(&out)?, b"kdbx-payload");
    #[cfg(unix)]
    assert_eq!(fs::metadata(&out)?.permissions().mode() & 0o777, 0o600);
    assert!(check_keepass_target(&out).is_err());
    assert!(write_keepass_file(&out, b"second").is_err());
    Ok(())
}
