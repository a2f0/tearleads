use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::hex_lower;

use crate::error::CliError;
use crate::keepass::crypto::Argon2KdfInput;
use crate::keepass::kdbx_format::DecryptedKdbx;
use crate::keepass::kdbx_xml::parse_kdbx_xml;
use crate::keepass::streams::{InnerStreamCipher, Salsa20Stream};
use crate::keepass::{
    KeepassAttachment, KeepassCredentials, KeepassCustomField, KeepassSkipped,
    read_keepass_database,
};
use crate::secrets::{MatrixSecretsFileContent, MatrixSecretsOutputContent};

/// Real KDBX 3.1 database produced by `KeePassXC` 2.7.4 (`keepassxc-cli import`).
const KEEPASSXC_274_KDBX31_B64: &str = concat!(
    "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",
);

/// Real KDBX 4 (AES-256-CBC + Argon2id + `ChaCha20` inner) written by `kdbxweb`.
const KDBXWEB_KDBX4_AES_ARGON2ID_B64: &str = concat!(
    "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",
);

/// Real KDBX 4 (`ChaCha20` outer + Argon2d + XML v2 key file) written by `kdbxweb`.
const KDBXWEB_KDBX4_CHACHA_ARGON2D_B64: &str = concat!(
    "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",
    "AAAA",
);

const KDBXWEB_XML_V2_KEYFILE: &str = "\
<?xml version=\"1.0\" encoding=\"utf-8\"?>
<KeyFile>
    <Meta>
        <Version>2.0</Version>
    </Meta>
    <Key>
        <Data Hash=\"D71D2278\">
            83E1BFBA 03318FA5 0CD7C1B6 20368F3B
            3E43BE3F E0B09CB1 5EC2AF56 DC388B2C
        </Data>
    </Key>
</KeyFile>";

#[test]
fn decrypts_real_keepassxc_274_kdbx31_fixture_with_all_fields_and_recycle_bin()
-> Result<(), CliError> {
    let bytes = decode_canonical_base64(KEEPASSXC_274_KDBX31_B64)
        .ok_or_else(|| CliError::Runtime("invalid KeePassXC fixture base64".to_owned()))?;
    let db = read_keepass_database(
        &bytes,
        &KeepassCredentials {
            password: Some("fixture-pass"),
            key_file: None,
        },
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;

    assert_eq!(db.name, "Family Vault");
    assert_eq!(db.root.name, "Family Vault");
    assert_eq!(
        db.skipped,
        KeepassSkipped {
            recycled_entries: 2,
            recycled_groups: 2,
        }
    );
    let bank = db
        .root
        .entries
        .first()
        .ok_or_else(|| CliError::Runtime("missing Bank entry".to_owned()))?;
    assert_eq!(bank.id, "YmFua2VudHJ5dXVpZDAwMQ==");
    assert_eq!(bank.title, "Bank");
    assert_eq!(bank.username, "root");
    assert_eq!(bank.password, "rootpw");
    assert_eq!(bank.url, "https://bank.example.com/login");
    assert_eq!(bank.created_at.as_deref(), Some("2024-01-15T09:30:00.000Z"));
    assert_eq!(
        bank.modified_at.as_deref(),
        Some("2025-03-02T10:00:00.000Z")
    );
    assert_eq!(bank.expires_at, None);

    assert_eq!(db.root.groups.len(), 1);
    let email = db
        .root
        .groups
        .first()
        .ok_or_else(|| CliError::Runtime("missing Email group".to_owned()))?;
    assert_eq!(email.name, "Email");
    let work = email
        .groups
        .first()
        .ok_or_else(|| CliError::Runtime("missing Work group".to_owned()))?;
    assert_eq!(work.name, "Work");
    let mail = work
        .entries
        .first()
        .ok_or_else(|| CliError::Runtime("missing Mail entry".to_owned()))?;
    assert_eq!(mail.title, "Mail");
    assert_eq!(mail.history_count, 1);
    assert_eq!(
        mail.attachments,
        vec![KeepassAttachment {
            name: "recovery.txt".to_owned(),
            byte_length: 25,
        }]
    );
    assert_eq!(
        mail.custom_fields,
        vec![
            KeepassCustomField {
                name: "Account number".to_owned(),
                value: "12-34".to_owned(),
                protected: false,
            },
            KeepassCustomField {
                name: "PIN".to_owned(),
                value: "4321".to_owned(),
                protected: true,
            },
            KeepassCustomField {
                name: "otp".to_owned(),
                value: "otpauth://totp/Mail:alice?secret=JBSWY3DPEHPK3PXP&issuer=Mail".to_owned(),
                protected: true,
            },
        ]
    );
    Ok(())
}

#[test]
fn decrypts_real_kdbxweb_kdbx4_aes_argon2id_and_chacha20_argon2d_fixtures() -> Result<(), CliError>
{
    let aes_bytes = decode_canonical_base64(KDBXWEB_KDBX4_AES_ARGON2ID_B64)
        .ok_or_else(|| CliError::Runtime("invalid kdbxweb AES fixture base64".to_owned()))?;
    let aes_db = read_keepass_database(
        &aes_bytes,
        &KeepassCredentials {
            password: Some("kdbx4-aes-pass"),
            key_file: None,
        },
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(aes_db.name, "Kdbx4 Aes");
    let app = aes_db
        .root
        .entries
        .first()
        .ok_or_else(|| CliError::Runtime("missing App Login entry".to_owned()))?;
    assert_eq!(app.title, "App Login");
    assert_eq!(app.username, "alice");
    assert_eq!(app.password, "aes-argon2id-pw!");
    assert_eq!(app.tags, vec!["prod".to_owned()]);
    assert_eq!(
        app.custom_fields,
        vec![KeepassCustomField {
            name: "PIN".to_owned(),
            value: "9876".to_owned(),
            protected: true,
        }]
    );

    let chacha_bytes = decode_canonical_base64(KDBXWEB_KDBX4_CHACHA_ARGON2D_B64)
        .ok_or_else(|| CliError::Runtime("invalid kdbxweb ChaCha fixture base64".to_owned()))?;
    let chacha_db = read_keepass_database(
        &chacha_bytes,
        &KeepassCredentials {
            password: Some("kdbx4-chacha-pass"),
            key_file: Some(KDBXWEB_XML_V2_KEYFILE.as_bytes()),
        },
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(chacha_db.name, "Kdbx4 ChaCha");
    let chacha_entry = chacha_db
        .root
        .entries
        .first()
        .ok_or_else(|| CliError::Runtime("missing ChaCha Entry".to_owned()))?;
    assert_eq!(chacha_entry.title, "ChaCha Entry");
    assert_eq!(chacha_entry.password, "chacha-argon2d-secret");
    Ok(())
}

#[test]
fn salsa20_matches_estream_set1_vector0_and_binary_protected_values_preserve_stream()
-> Result<(), CliError> {
    // Official DJB / eSTREAM Salsa20/20 256-bit key Set 1, Vector 0:
    // key = [0x80, 0, ..., 0], nonce = [0; 8].
    let mut key = [0_u8; 32];
    key[0] = 0x80;
    let mut stream = Salsa20Stream::new(&key, [0_u8; 8]);
    let mut block0 = [0_u8; 64];
    stream.apply_keystream(&mut block0);
    assert_eq!(
        hex_lower(&block0),
        "e3be8fdd8beca2e3ea8ef9475b29a6e7003951e1097a5c38d23b7a5fad9f6844\
         b22c97559e2723c7cbbd3fe4fc8d9a0744652a83e72a9c461876af4d7ef1a117"
    );

    // Both <Meta><Binaries><Binary ID="0" Protected="True"> AND inline
    // <Binary><Value Protected="True"> holding non-UTF-8 bytes must advance the
    // inner stream without failing UTF-8 decoding, keeping later <String> values intact.
    let stream_key = [0x99_u8; 32];
    let mut enc =
        InnerStreamCipher::new(2, &stream_key).map_err(|e| CliError::Runtime(e.to_string()))?;
    let mut meta_bin = vec![0x80_u8, 0xFF, 0x00, 0xC1, 0xC2, 0xFE, 0x99];
    enc.apply_keystream(&mut meta_bin);
    let enc_meta_bin_b64 = encode_canonical_base64(&meta_bin);
    let mut raw_bin = vec![0xFF_u8, 0xFE, 0x00, 0x80, 0xC0];
    enc.apply_keystream(&mut raw_bin);
    let enc_bin_b64 = encode_canonical_base64(&raw_bin);
    let mut raw_pw = b"after-binary-pw".to_vec();
    enc.apply_keystream(&mut raw_pw);
    let enc_pw_b64 = encode_canonical_base64(&raw_pw);

    let xml = format!(
        "<KeePassFile><Meta><DatabaseName>BinTest</DatabaseName>\
         <Binaries><Binary ID=\"0\" Protected=\"True\">{enc_meta_bin_b64}</Binary></Binaries>\
         </Meta><Root><Group>\
         <UUID>AQEBAQEBAQEBAQEBAQEBAQ==</UUID><Name>Root</Name><Entry>\
         <UUID>AgICAgICAgICAgICAgICAg==</UUID>\
         <Binary><Key>meta.bin</Key><Value Ref=\"0\"/></Binary>\
         <Binary><Key>raw.bin</Key><Value Protected=\"True\">{enc_bin_b64}</Value></Binary>\
         <String><Key>Title</Key><Value>WithBin</Value></String>\
         <String><Key>Password</Key><Value Protected=\"True\">{enc_pw_b64}</Value></String>\
         </Entry></Group></Root></KeePassFile>"
    );
    let dec =
        InnerStreamCipher::new(2, &stream_key).map_err(|e| CliError::Runtime(e.to_string()))?;
    let db = parse_kdbx_xml(DecryptedKdbx {
        major_version: 3,
        header_sha256: [0_u8; 32],
        inner_stream: dec,
        inner_binary_lengths: Vec::new(),
        xml: zeroize::Zeroizing::new(xml),
    })
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    let entry = db
        .root
        .entries
        .first()
        .ok_or_else(|| CliError::Runtime("missing WithBin entry".to_owned()))?;
    assert_eq!(entry.password, "after-binary-pw");
    assert_eq!(
        entry.attachments,
        vec![
            KeepassAttachment {
                name: "meta.bin".to_owned(),
                byte_length: 7,
            },
            KeepassAttachment {
                name: "raw.bin".to_owned(),
                byte_length: 5,
            },
        ]
    );

    // Redacted Debug formatting never exposes secret contents.
    let env_dbg = format!(
        "{:?}",
        MatrixSecretsFileContent::Env("TOP_SECRET=xyz".to_owned())
    );
    assert!(!env_dbg.contains("TOP_SECRET"));
    let out_dbg = format!(
        "{:?}",
        MatrixSecretsOutputContent::Text("PRIVATE_KEY".to_owned())
    );
    assert!(!out_dbg.contains("PRIVATE_KEY"));
    Ok(())
}

#[test]
fn argon2_input_hides_its_secret_key() {
    let shown = format!(
        "{:?}",
        Argon2KdfInput {
            algorithm: argon2::Algorithm::Argon2id,
            version: 0x13,
            salt: &[1],
            memory_bytes: 1024,
            iterations: 1,
            parallelism: 1,
            secret_key: Some(&[0x6e; 4]),
            assoc_data: None,
        }
    );
    assert!(shown.contains("[REDACTED]"), "{shown}");
    assert!(!shown.contains("110, 110"), "{shown}");
}
