use std::io::Write;

use flate2::Compression;
use flate2::write::GzEncoder;
use sha2::{Digest, Sha256};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::hex_lower;

use crate::error::CliError;
use crate::keepass::crypto::{
    OuterCipher, decrypt_outer_payload, derive_aes_kdf, encrypt_outer_aes256_cbc, parse_key_file,
};
use crate::keepass::kdbx_header::{CIPHER_AES256, KDBX_SIG1, KDBX_SIG2};
use crate::keepass::streams::InnerStreamCipher;
use crate::keepass::xml::{escape_xml, parse_xml};
use crate::keepass::{
    KeepassCredentials, KeepassCustomField, KeepassErrorKind, KeepassKdfConfig, KeepassOutputEntry,
    KeepassOutputGroup, KeepassWriteOptions, read_keepass_database, write_keepass_database,
};

pub(crate) const FAST_TEST_KDF: KeepassKdfConfig = KeepassKdfConfig {
    memory_bytes: 64 * 1024,
    iterations: 1,
    parallelism: 1,
};

fn build_xml_v2_keyfile(key: &[u8; 32]) -> Vec<u8> {
    let hex_key = hex_lower(key).to_ascii_uppercase();
    let digest = Sha256::digest(key);
    let hash_hex = hex_lower(digest.get(..4).unwrap_or(&[])).to_ascii_uppercase();
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <KeyFile><Meta><Version>2.0</Version></Meta>\
         <Key><Data Hash=\"{hash_hex}\">{hex_key}</Data></Key></KeyFile>"
    )
    .into_bytes()
}

#[test]
fn key_file_formats_and_xml_parser_handle_all_keepass_variants() -> Result<(), CliError> {
    let raw_key = [0xAB_u8; 32];
    assert_eq!(
        *parse_key_file(&raw_key).map_err(|e| CliError::Runtime(e.to_string()))?,
        raw_key
    );

    let hex_key = hex_lower(&raw_key);
    assert_eq!(
        *parse_key_file(hex_key.as_bytes()).map_err(|e| CliError::Runtime(e.to_string()))?,
        raw_key
    );

    let v1_b64 = encode_canonical_base64(&raw_key);
    let v1_xml = format!(
        "<?xml version=\"1.0\"?><KeyFile><Meta><Version>1.00</Version></Meta><Key><Data>{v1_b64}</Data></Key></KeyFile>"
    );
    assert_eq!(
        *parse_key_file(v1_xml.as_bytes()).map_err(|e| CliError::Runtime(e.to_string()))?,
        raw_key
    );

    let v2_xml = build_xml_v2_keyfile(&raw_key);
    assert_eq!(
        *parse_key_file(&v2_xml).map_err(|e| CliError::Runtime(e.to_string()))?,
        raw_key
    );

    // Corrupted Hash attribute on XML v2 key file must be rejected.
    let bad_v2 = String::from_utf8_lossy(&v2_xml).replace("Hash=\"", "Hash=\"00000000\" x=\"");
    assert!(parse_key_file(bad_v2.as_bytes()).is_err());

    // Arbitrary file falls back to SHA-256(bytes).
    let arbitrary = b"arbitrary key material bytes";
    let expected_arb: [u8; 32] = Sha256::digest(arbitrary).into();
    assert_eq!(
        *parse_key_file(arbitrary).map_err(|e| CliError::Runtime(e.to_string()))?,
        expected_arb
    );

    // XML entities, CDATA, comments, and escaping round-trip.
    let parsed = parse_xml(
        "<!-- comment --><Root attr=\"a&amp;b\"><Child><![CDATA[<raw & text>]]></Child><Num>&#x41;&#66;</Num></Root>",
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(parsed.attr("attr"), Some("a&b"));
    assert_eq!(parsed.child_text("Child"), Some("<raw & text>"));
    assert_eq!(parsed.child_text("Num"), Some("AB"));
    assert_eq!(escape_xml("<a&b>\"'"), "&lt;a&amp;b&gt;&quot;&apos;");
    Ok(())
}

fn sample_kdbx4_tree() -> KeepassOutputGroup {
    let fixed_uuid = encode_canonical_base64(&[0x11_u8; 16]);
    KeepassOutputGroup {
        id: Some(fixed_uuid.clone()),
        name: "Personal".to_owned(),
        groups: vec![KeepassOutputGroup {
            id: None,
            name: "Work <Ops>".to_owned(),
            groups: Vec::new(),
            entries: vec![KeepassOutputEntry {
                id: Some(fixed_uuid), // duplicate UUID -> writer must regenerate
                title: "GitHub".to_owned(),
                username: "alice@example.com".to_owned(),
                password: "s3cr3t-p@ss!".to_owned(),
                url: "https://github.com".to_owned(),
                notes: "Line 1\nLine 2".to_owned(),
                tags: vec!["dev".to_owned(), "prod".to_owned()],
                expires_at: Some("2027-01-15T00:00:00.000Z".to_owned()),
                created_at: Some("2026-04-01T12:00:00.000Z".to_owned()),
                custom_fields: vec![
                    KeepassCustomField {
                        name: "otp".to_owned(),
                        value: "otpauth://totp/GitHub:alice?secret=JBSWY3DPEHPK3PXP".to_owned(),
                        protected: true,
                    },
                    KeepassCustomField {
                        name: "Region".to_owned(),
                        value: "us-east-1".to_owned(),
                        protected: false,
                    },
                ],
            }],
        }],
        entries: Vec::new(),
    }
}

#[test]
fn kdbx4_roundtrip_password_keyfile_tampering_and_wrong_key_checks() -> Result<(), CliError> {
    let root = sample_kdbx4_tree();
    let key_file = build_xml_v2_keyfile(&[0x42_u8; 32]);
    let kdbx = write_keepass_database(
        &root,
        &KeepassWriteOptions {
            name: "Vault & Keys",
            password: Some("correct-horse"),
            key_file: Some(&key_file),
            now_iso: "2026-04-01T12:00:00.000Z",
            kdf: FAST_TEST_KDF,
        },
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;

    let db = read_keepass_database(
        &kdbx,
        &KeepassCredentials {
            password: Some("correct-horse"),
            key_file: Some(&key_file),
        },
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(db.name, "Vault & Keys");
    assert_eq!(db.root.name, "Personal");
    assert_eq!(db.root.groups.len(), 1);
    let work = db
        .root
        .groups
        .first()
        .ok_or_else(|| CliError::Runtime("missing work group".to_owned()))?;
    assert_eq!(work.name, "Work <Ops>");
    let entry = work
        .entries
        .first()
        .ok_or_else(|| CliError::Runtime("missing entry".to_owned()))?;
    assert_ne!(entry.id, db.root.id);
    assert_eq!(entry.title, "GitHub");
    assert_eq!(entry.username, "alice@example.com");
    assert_eq!(entry.password, "s3cr3t-p@ss!");
    assert_eq!(entry.url, "https://github.com");
    assert_eq!(entry.notes, "Line 1\nLine 2");
    assert_eq!(entry.tags, vec!["dev".to_owned(), "prod".to_owned()]);
    assert_eq!(
        entry.expires_at.as_deref(),
        Some("2027-01-15T00:00:00.000Z")
    );
    assert_eq!(entry.custom_fields.len(), 2);
    assert_eq!(
        entry
            .custom_fields
            .first()
            .map(|f| (f.name.as_str(), f.protected)),
        Some(("otp", true))
    );

    // Wrong password, tampered body, and non-KDBX magic checks.
    assert_kdbx4_error_cases(&kdbx, &key_file);

    // Key-file-only DB opened with empty password ("") exercises blank-password retry.
    let kf_only = write_keepass_database(
        &root,
        &KeepassWriteOptions {
            name: "KeyFileOnly",
            password: None,
            key_file: Some(&key_file),
            now_iso: "2026-04-01T12:00:00.000Z",
            kdf: FAST_TEST_KDF,
        },
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    let reopened = read_keepass_database(
        &kf_only,
        &KeepassCredentials {
            password: Some(""),
            key_file: Some(&key_file),
        },
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(reopened.name, "KeyFileOnly");
    Ok(())
}

fn assert_kdbx4_error_cases(kdbx: &[u8], key_file: &[u8]) {
    let wrong = read_keepass_database(
        kdbx,
        &KeepassCredentials {
            password: Some("wrong-horse"),
            key_file: Some(key_file),
        },
    );
    assert_eq!(
        wrong.err().map(|e| e.kind),
        Some(KeepassErrorKind::WrongKey)
    );

    let mut tampered = kdbx.to_vec();
    if let Some(last) = tampered.last_mut() {
        *last ^= 0xFF;
    }
    let tampered_err = read_keepass_database(
        &tampered,
        &KeepassCredentials {
            password: Some("correct-horse"),
            key_file: Some(key_file),
        },
    );
    assert_eq!(
        tampered_err.err().map(|e| e.kind),
        Some(KeepassErrorKind::Corrupt)
    );

    let not_kdbx = read_keepass_database(
        b"not a keepass database at all",
        &KeepassCredentials {
            password: Some("x"),
            key_file: None,
        },
    );
    assert_eq!(
        not_kdbx.err().map(|e| e.kind),
        Some(KeepassErrorKind::NotKdbx)
    );
}

fn push_tlv_u16(out: &mut Vec<u8>, id: u8, data: &[u8]) {
    out.push(id);
    out.extend_from_slice(&u16::try_from(data.len()).unwrap_or(0).to_le_bytes());
    out.extend_from_slice(data);
}

fn build_test_kdbx31(password: &str) -> Result<Vec<u8>, CliError> {
    let master_seed = [0x12_u8; 32];
    let transform_seed = [0x34_u8; 32];
    let iv = [0x56_u8; 16];
    let protected_key = [0x78_u8; 32];
    let stream_start = [0x9A_u8; 32];

    let mut header = Vec::new();
    header.extend_from_slice(&KDBX_SIG1.to_le_bytes());
    header.extend_from_slice(&KDBX_SIG2.to_le_bytes());
    header.extend_from_slice(&1_u16.to_le_bytes());
    header.extend_from_slice(&3_u16.to_le_bytes());
    push_tlv_u16(&mut header, 2, &CIPHER_AES256);
    push_tlv_u16(&mut header, 3, &1_u32.to_le_bytes());
    push_tlv_u16(&mut header, 4, &master_seed);
    push_tlv_u16(&mut header, 5, &transform_seed);
    push_tlv_u16(&mut header, 6, &10_u64.to_le_bytes());
    push_tlv_u16(&mut header, 7, &iv);
    push_tlv_u16(&mut header, 8, &protected_key);
    push_tlv_u16(&mut header, 9, &stream_start);
    push_tlv_u16(&mut header, 10, &2_u32.to_le_bytes()); // Salsa20/20
    push_tlv_u16(&mut header, 0, b"\r\n\r\n");

    let header_hash_b64 = encode_canonical_base64(&Sha256::digest(&header));
    let mut salsa =
        InnerStreamCipher::new(2, &protected_key).map_err(|e| CliError::Runtime(e.to_string()))?;
    let mut enc_val = |plain: &str| -> String {
        let mut b = plain.as_bytes().to_vec();
        salsa.apply_keystream(&mut b);
        encode_canonical_base64(&b)
    };
    let rb_uuid = encode_canonical_base64(&[0xEE_u8; 16]);
    let recycled_pw = enc_val("deleted-secret");
    let history_pw = enc_val("old-secret");
    let live_pw = enc_val("live-secret-after-history");

    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?><KeePassFile>\
         <Meta><DatabaseName>Legacy31</DatabaseName><HeaderHash>{header_hash_b64}</HeaderHash>\
         <RecycleBinEnabled>True</RecycleBinEnabled><RecycleBinUUID>{rb_uuid}</RecycleBinUUID></Meta>\
         <Root><Group><UUID>AQEBAQEBAQEBAQEBAQEBAQ==</UUID><Name>Root</Name>\
         <Group><UUID>{rb_uuid}</UUID><Name>Recycle Bin</Name>\
           <Entry><UUID>AgICAgICAgICAgICAgICAg==</UUID>\
             <String><Key>Title</Key><Value>Trashed</Value></String>\
             <String><Key>Password</Key><Value Protected=\"True\">{recycled_pw}</Value></String>\
           </Entry></Group>\
         <Group><UUID>AwMDAwMDAwMDAwMDAwMDAw==</UUID><Name>Active</Name>\
           <Entry><UUID>BAQEBAQEBAQEBAQEBAQEBA==</UUID>\
             <History><Entry><String><Key>Password</Key><Value Protected=\"True\">{history_pw}</Value></String></Entry></History>\
             <String><Key>Title</Key><Value>Server</Value></String>\
             <String><Key>Password</Key><Value Protected=\"True\">{live_pw}</Value></String>\
           </Entry></Group>\
         </Group></Root></KeePassFile>"
    );

    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(xml.as_bytes())?;
    let compressed = gz.finish()?;

    let mut payload = Vec::new();
    payload.extend_from_slice(&stream_start);
    payload.extend_from_slice(&0_u32.to_le_bytes());
    payload.extend_from_slice(&Sha256::digest(&compressed));
    payload.extend_from_slice(&u32::try_from(compressed.len()).unwrap_or(0).to_le_bytes());
    payload.extend_from_slice(&compressed);
    payload.extend_from_slice(&1_u32.to_le_bytes());
    payload.extend_from_slice(&[0_u8; 32]);
    payload.extend_from_slice(&0_u32.to_le_bytes());

    let pw_hash: [u8; 32] = Sha256::digest(password.as_bytes()).into();
    let composite: [u8; 32] = Sha256::digest(pw_hash).into();
    let transformed = derive_aes_kdf(&composite, &transform_seed, 10)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let mut mh = Sha256::new();
    mh.update(master_seed);
    mh.update(*transformed);
    let master_key: [u8; 32] = mh.finalize().into();

    let encrypted = encrypt_outer_aes256_cbc(&master_key, &iv, &payload)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    header.extend_from_slice(&encrypted);
    Ok(header)
}

#[test]
fn kdbx31_reader_decrypts_salsa20_in_document_order_and_skips_recycle_bin() -> Result<(), CliError>
{
    let kdbx3 = build_test_kdbx31("legacy-pass")?;
    let db = read_keepass_database(
        &kdbx3,
        &KeepassCredentials {
            password: Some("legacy-pass"),
            key_file: None,
        },
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(db.name, "Legacy31");
    assert_eq!(db.skipped.recycled_groups, 1);
    assert_eq!(db.skipped.recycled_entries, 1);
    assert_eq!(db.root.groups.len(), 1);
    let active = db
        .root
        .groups
        .first()
        .ok_or_else(|| CliError::Runtime("missing active group".to_owned()))?;
    assert_eq!(active.name, "Active");
    let entry = active
        .entries
        .first()
        .ok_or_else(|| CliError::Runtime("missing server entry".to_owned()))?;
    assert_eq!(entry.title, "Server");
    assert_eq!(entry.password, "live-secret-after-history");
    assert_eq!(entry.history_count, 1);

    assert_eq!(
        read_keepass_database(
            &kdbx3,
            &KeepassCredentials {
                password: Some("bad"),
                key_file: None,
            },
        )
        .err()
        .map(|e| e.kind),
        Some(KeepassErrorKind::WrongKey)
    );
    // ChaCha20 outer cipher decrypt is its own involution and rejects non-12-byte IVs.
    let key = [0x33_u8; 32];
    let nonce = [0x44_u8; 12];
    let enc = decrypt_outer_payload(OuterCipher::ChaCha20, &key, &nonce, b"chacha20-outer")
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_ne!(enc.as_slice(), b"chacha20-outer");
    let dec = decrypt_outer_payload(OuterCipher::ChaCha20, &key, &nonce, &enc)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(dec.as_slice(), b"chacha20-outer");
    assert_eq!(
        decrypt_outer_payload(OuterCipher::ChaCha20, &key, &[0_u8; 16], &enc)
            .err()
            .map(|e| e.kind),
        Some(KeepassErrorKind::Corrupt)
    );
    Ok(())
}

#[test]
fn times_in_years_too_far_away_are_refused() {
    use crate::keepass::kdbx_time::{parse_iso_to_unix_secs, parse_kdbx_timestamp};
    use crate::keepass::passcode_map::expiration_date_from_iso;

    for year in [
        "30000000000000000",
        "-30000000000000000",
        "9223372036854775807",
    ] {
        let time = format!("{year}-01-01T00:00:00Z");
        assert_eq!(parse_iso_to_unix_secs(&time), None, "{time}");
        assert_eq!(parse_kdbx_timestamp(&time, 3), None, "{time}");
        assert_eq!(expiration_date_from_iso(Some(&time)), "", "{time}");
    }
    assert_eq!(
        parse_kdbx_timestamp("12026-01-01T00:00:00Z", 3).as_deref(),
        Some("+012026-01-01T00:00:00.000Z")
    );
}
