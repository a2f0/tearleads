use std::collections::BTreeMap;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::{PermissionsExt, symlink};

use crate::error::CliError;
use crate::secrets::documents::{
    ExportSecretDocument, PASSCODE_DOCUMENT_KIND, SecretFileResult, secret_document_from_file,
    secret_file_from_document,
};
use crate::secrets::env_file::{
    EnvFileLine, EnvLinesLeftOut, EnvVariable, env_lines_left_out, format_env_file_line,
    is_env_file_name, parse_env_file_text,
};
use crate::secrets::read::{
    MatrixSecretsReadOptions, read_matrix_secrets, read_matrix_secrets_with_options,
};
use crate::secrets::write::{check_matrix_secrets_target, write_matrix_secrets};
use crate::secrets::{
    MatrixSecretsFile, MatrixSecretsFileContent, MatrixSecretsOutputContent,
    MatrixSecretsOutputFile, MatrixSecretsOutputFolder, MatrixSecretsSkipped,
};
use crate::test_support::TempDirGuard;

#[test]
fn env_file_classification_parsing_and_formatting_match_ts_rules() {
    assert!(is_env_file_name(".env"));
    assert!(is_env_file_name(".env.local"));
    assert!(is_env_file_name("app.env"));
    assert!(is_env_file_name("app.env.prod-1"));
    assert!(!is_env_file_name("notes.txt"));
    assert!(!is_env_file_name("app.env.bad.extra"));

    let raw = "# top comment\n\nexport API_KEY=\"secret-1\"\nPLAIN=hello\nSINGLE='a b'\n1BAD=no\ngarbage\n";
    let parsed = parse_env_file_text(raw);
    assert_eq!(
        parsed,
        vec![
            EnvVariable {
                key: "API_KEY".to_owned(),
                value: "secret-1".to_owned(),
            },
            EnvVariable {
                key: "PLAIN".to_owned(),
                value: "hello".to_owned(),
            },
            EnvVariable {
                key: "SINGLE".to_owned(),
                value: "a b".to_owned(),
            },
        ]
    );
    assert_eq!(
        env_lines_left_out(raw),
        EnvLinesLeftOut {
            comments: 1,
            other: 2,
        }
    );

    assert_eq!(
        format_env_file_line("SIMPLE", "abc_123"),
        EnvFileLine::Line("SIMPLE=abc_123".to_owned())
    );
    assert_eq!(
        format_env_file_line("SPACED", "hello world"),
        EnvFileLine::Line("SPACED='hello world'".to_owned())
    );
    assert_eq!(
        format_env_file_line("APOSTROPHE", "it's ok"),
        EnvFileLine::Line("APOSTROPHE=\"it's ok\"".to_owned())
    );
    assert!(matches!(
        format_env_file_line("BOTH", "it's $100"),
        EnvFileLine::Problem(_)
    ));
    assert!(matches!(
        format_env_file_line("MULTI", "line1\nline2"),
        EnvFileLine::Problem(_)
    ));
    assert!(matches!(
        format_env_file_line("HAS_NUL", "a\0b"),
        EnvFileLine::Problem(_)
    ));
    assert!(matches!(
        format_env_file_line("1INVALID", "ok"),
        EnvFileLine::Problem(_)
    ));
}

#[test]
fn safe_directory_walker_skips_dotfiles_symlinks_oversize_and_enforces_entry_cap()
-> Result<(), CliError> {
    let tmp = TempDirGuard::new("secrets-walk")?;
    let root = tmp.path().join("vault");
    fs::create_dir_all(root.join("sub"))?;
    fs::create_dir_all(root.join(".git"))?;
    fs::write(root.join(".env"), "IGNORED=1\n")?;
    fs::write(root.join(".git/config"), "ignored")?;
    fs::write(root.join("app.env"), "FOO=bar\n")?;
    fs::write(root.join("cert.pem"), "-----BEGIN CERT-----\n")?;
    fs::write(root.join("sub/raw.bin"), [0_u8, 1, 2, 0xFF])?;
    fs::write(root.join("sub/bad_utf8.dat"), [0xFF_u8, 0xFE, 0xFD])?;
    fs::write(root.join("too_big.txt"), vec![b'x'; 65])?;

    #[cfg(unix)]
    {
        symlink(root.join("app.env"), root.join("link.env"))?;
        symlink(root.join("sub"), root.join("dir_link"))?;
    }

    let opts = MatrixSecretsReadOptions {
        file_bytes: 64,
        entries: 100,
        total_bytes: 1024,
    };
    let tree = read_matrix_secrets_with_options(&root, opts)?;
    assert_eq!(tree.root.name, "vault");
    assert_eq!(tree.root.files.len(), 2);
    assert_eq!(
        tree.root.files.first().map(|f| f.name.as_str()),
        Some("app.env")
    );
    assert!(matches!(
        tree.root.files.first().map(|f| &f.content),
        Some(MatrixSecretsFileContent::Env(text)) if text == "FOO=bar\n"
    ));
    assert!(matches!(
        tree.root.files.get(1).map(|f| &f.content),
        Some(MatrixSecretsFileContent::Text(text)) if text.contains("BEGIN CERT")
    ));
    assert_eq!(tree.root.folders.len(), 1);
    let sub = tree
        .root
        .folders
        .first()
        .ok_or_else(|| CliError::Runtime("missing sub folder".to_owned()))?;
    assert_eq!(sub.path, "sub");
    assert_eq!(sub.files.len(), 2);
    assert!(matches!(
        sub.files.first().map(|f| &f.content),
        Some(MatrixSecretsFileContent::Binary(b)) if b == &[0xFF, 0xFE, 0xFD]
    ));
    assert!(matches!(
        sub.files.get(1).map(|f| &f.content),
        Some(MatrixSecretsFileContent::Binary(b)) if b == &[0, 1, 2, 0xFF]
    ));
    assert_eq!(
        tree.skipped,
        MatrixSecretsSkipped {
            hidden: 2,
            links: if cfg!(unix) { 2 } else { 0 },
            special: 0,
            too_large: 1,
        }
    );

    // Root symlink itself IS followed (matching packages/matrix-secrets).
    #[cfg(unix)]
    {
        let root_link = tmp.path().join("vault-symlink");
        symlink(&root, &root_link)?;
        let via_link = read_matrix_secrets_with_options(&root_link, opts)?;
        assert_eq!(via_link.root.files.len(), 2);
    }

    // Entry cap refusal.
    let cap_err = read_matrix_secrets_with_options(
        &root,
        MatrixSecretsReadOptions {
            file_bytes: 64,
            entries: 2,
            total_bytes: 1024,
        },
    );
    assert!(cap_err.is_err());

    // Cumulative total-bytes cap refusal.
    let total_err = read_matrix_secrets_with_options(
        &root,
        MatrixSecretsReadOptions {
            file_bytes: 64,
            entries: 100,
            total_bytes: 10,
        },
    );
    assert!(total_err.is_err());

    // Non-directory refusal.
    let file_err = read_matrix_secrets(&root.join("app.env"));
    assert!(file_err.is_err());
    Ok(())
}

#[test]
fn safe_exporter_writes_0700_0600_and_refuses_collisions_and_nonempty_targets()
-> Result<(), CliError> {
    let tmp = TempDirGuard::new("secrets-write")?;
    let dest = tmp.path().join("exported");
    let tree = MatrixSecretsOutputFolder {
        name: "exported".to_owned(),
        files: vec![MatrixSecretsOutputFile {
            name: "app.env".to_owned(),
            content: MatrixSecretsOutputContent::Text("A=1\n".to_owned()),
        }],
        folders: vec![MatrixSecretsOutputFolder {
            name: "nested".to_owned(),
            files: vec![MatrixSecretsOutputFile {
                name: "key.bin".to_owned(),
                content: MatrixSecretsOutputContent::Binary(vec![0, 9, 255]),
            }],
            folders: Vec::new(),
        }],
    };
    write_matrix_secrets(&dest, &tree)?;
    assert_eq!(fs::read_to_string(dest.join("app.env"))?, "A=1\n");
    assert_eq!(fs::read(dest.join("nested/key.bin"))?, vec![0, 9, 255]);

    #[cfg(unix)]
    {
        assert_eq!(fs::metadata(&dest)?.permissions().mode() & 0o777, 0o700);
        assert_eq!(
            fs::metadata(dest.join("nested"))?.permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(dest.join("app.env"))?.permissions().mode() & 0o777,
            0o600
        );
    }

    // Non-empty directory refusal.
    assert!(check_matrix_secrets_target(&dest).is_err());

    // Case-insensitive collision refusal (before creating target).
    let case_dest = tmp.path().join("case-collide");
    let case_tree = MatrixSecretsOutputFolder {
        name: "x".to_owned(),
        files: vec![
            MatrixSecretsOutputFile {
                name: "App.env".to_owned(),
                content: MatrixSecretsOutputContent::Text("A=1\n".to_owned()),
            },
            MatrixSecretsOutputFile {
                name: "app.env".to_owned(),
                content: MatrixSecretsOutputContent::Text("A=2\n".to_owned()),
            },
        ],
        folders: Vec::new(),
    };
    assert!(write_matrix_secrets(&case_dest, &case_tree).is_err());
    assert!(!case_dest.exists());

    // Unicode NFC/NFD collision refusal.
    let nfc_dest = tmp.path().join("nfc-collide");
    let nfc_tree = MatrixSecretsOutputFolder {
        name: "x".to_owned(),
        files: vec![
            MatrixSecretsOutputFile {
                name: "cafe\u{0301}.env".to_owned(),
                content: MatrixSecretsOutputContent::Text("A=1\n".to_owned()),
            },
            MatrixSecretsOutputFile {
                name: "caf\u{00e9}.env".to_owned(),
                content: MatrixSecretsOutputContent::Text("A=2\n".to_owned()),
            },
        ],
        folders: Vec::new(),
    };
    assert!(write_matrix_secrets(&nfc_dest, &nfc_tree).is_err());
    assert!(!nfc_dest.exists());

    // Invalid filename traversal refusal.
    let bad_dest = tmp.path().join("bad-name");
    let bad_tree = MatrixSecretsOutputFolder {
        name: "x".to_owned(),
        files: vec![MatrixSecretsOutputFile {
            name: "../escape.env".to_owned(),
            content: MatrixSecretsOutputContent::Text("A=1\n".to_owned()),
        }],
        folders: Vec::new(),
    };
    assert!(write_matrix_secrets(&bad_dest, &bad_tree).is_err());
    Ok(())
}

#[test]
fn secret_document_mappers_roundtrip_env_text_binary_and_flag_problems() {
    let env_spec = secret_document_from_file(
        "ctr-1",
        &MatrixSecretsFile {
            name: "api.env".to_owned(),
            path: "api.env".to_owned(),
            modified_at: "2026-04-01T12:00:00.000Z".to_owned(),
            content: MatrixSecretsFileContent::Env("HOST=localhost\nTOKEN='a b'\n".to_owned()),
        },
    );
    assert_eq!(env_spec.kind, "env_file");
    assert_eq!(env_spec.rows.len(), 2);

    let env_back = secret_file_from_document(&ExportSecretDocument {
        kind: env_spec.kind.clone(),
        fields: env_spec.fields.clone(),
        rows: env_spec.rows.clone(),
    });
    assert_eq!(
        env_back,
        SecretFileResult::EnvFile(MatrixSecretsOutputFile {
            name: "api.env".to_owned(),
            content: MatrixSecretsOutputContent::Text("HOST=localhost\nTOKEN='a b'\n".to_owned()),
        })
    );

    // Text passcode with `Contents`.
    let txt_spec = secret_document_from_file(
        "ctr-1",
        &MatrixSecretsFile {
            name: "tls.pem".to_owned(),
            path: "tls.pem".to_owned(),
            modified_at: "2026-04-01T12:00:00.000Z".to_owned(),
            content: MatrixSecretsFileContent::Text("PEM-BODY".to_owned()),
        },
    );
    assert_eq!(txt_spec.kind, PASSCODE_DOCUMENT_KIND);
    let txt_back = secret_file_from_document(&ExportSecretDocument {
        kind: txt_spec.kind,
        fields: txt_spec.fields,
        rows: txt_spec.rows,
    });
    assert_eq!(
        txt_back,
        SecretFileResult::Passcode(MatrixSecretsOutputFile {
            name: "tls.pem".to_owned(),
            content: MatrixSecretsOutputContent::Text("PEM-BODY".to_owned()),
        })
    );

    // Binary passcode with `Contents (base64)`.
    let bin_bytes = vec![0_u8, 1, 2, 0xFF, 0x10];
    let bin_spec = secret_document_from_file(
        "ctr-1",
        &MatrixSecretsFile {
            name: "key.der".to_owned(),
            path: "key.der".to_owned(),
            modified_at: "2026-04-01T12:00:00.000Z".to_owned(),
            content: MatrixSecretsFileContent::Binary(bin_bytes.clone()),
        },
    );
    let bin_back = secret_file_from_document(&ExportSecretDocument {
        kind: bin_spec.kind,
        fields: bin_spec.fields,
        rows: bin_spec.rows,
    });
    assert_eq!(
        bin_back,
        SecretFileResult::Passcode(MatrixSecretsOutputFile {
            name: "key.der".to_owned(),
            content: MatrixSecretsOutputContent::Binary(bin_bytes),
        })
    );

    // Invalid base64 returns Unwritable; regular passcode without Contents returns NotAFile.
    let mut bad_row = BTreeMap::new();
    let _ = bad_row.insert("name".to_owned(), "Contents (base64)".to_owned());
    let _ = bad_row.insert("value".to_owned(), "!!!not-base64!!!".to_owned());
    let bad_res = secret_file_from_document(&ExportSecretDocument {
        kind: PASSCODE_DOCUMENT_KIND.to_owned(),
        fields: BTreeMap::from([("title".to_owned(), "bad.bin".to_owned())]),
        rows: vec![bad_row],
    });
    assert!(matches!(bad_res, SecretFileResult::Unwritable { .. }));

    let skip_res = secret_file_from_document(&ExportSecretDocument {
        kind: PASSCODE_DOCUMENT_KIND.to_owned(),
        fields: BTreeMap::from([
            ("title".to_owned(), "GitHub".to_owned()),
            ("username".to_owned(), "alice".to_owned()),
        ]),
        rows: Vec::new(),
    });
    assert_eq!(skip_res, SecretFileResult::NotAFile);
}
