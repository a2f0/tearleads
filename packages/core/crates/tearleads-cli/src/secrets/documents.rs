//! Bidirectional mapping between matrix-secrets files and Tearleads `.env` /
//! `passcode` documents (`secretDocuments.ts` and `secretFiles.ts` parity).

use std::collections::BTreeMap;
use std::fmt;

use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::secrets::env_file::{EnvFileLine, format_env_file_line, parse_env_file_text};
use crate::secrets::{
    MatrixSecretsFile, MatrixSecretsFileContent, MatrixSecretsOutputContent,
    MatrixSecretsOutputFile,
};

/// Document kind for `.env` files.
pub(crate) const ENV_FILE_DOCUMENT_KIND: &str = "env_file";
/// Structured field holding a `.env` file's filename.
pub(crate) const ENV_FILE_NAME_FIELD: &str = "fileName";
/// Row field holding an environment variable key.
pub(crate) const ENV_FILE_VARIABLE_KEY_FIELD: &str = "key";
/// Row field holding an environment variable value.
pub(crate) const ENV_FILE_VARIABLE_VALUE_FIELD: &str = "value";

/// Document kind for passcodes.
pub(crate) const PASSCODE_DOCUMENT_KIND: &str = "passcode";
/// Row field holding an extra passcode attribute name.
pub(crate) const PASSCODE_ATTRIBUTE_NAME_FIELD: &str = "name";
/// Row field holding an extra passcode attribute value.
pub(crate) const PASSCODE_ATTRIBUTE_VALUE_FIELD: &str = "value";
/// Row field marking an extra passcode attribute protected (`"true"` or blank).
pub(crate) const PASSCODE_ATTRIBUTE_PROTECTED_FIELD: &str = "protected";
/// Canonical protected marker string.
pub(crate) const PASSCODE_ATTRIBUTE_PROTECTED: &str = "true";

/// Passcode attribute holding a text secret file's contents.
pub(crate) const CONTENTS_ATTRIBUTE: &str = "Contents";
/// Passcode attribute holding a binary secret file's base64 contents.
pub(crate) const BASE64_CONTENTS_ATTRIBUTE: &str = "Contents (base64)";

/// Document specification ready for seeded upload during restore.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct RestoreDocumentSpec {
    /// Target container ID.
    pub(crate) folder_id: String,
    /// Document kind (`env_file` or `passcode`).
    pub(crate) kind: String,
    /// Non-blank structured fields.
    pub(crate) fields: BTreeMap<String, String>,
    /// Ordered attribute/variable rows.
    pub(crate) rows: Vec<BTreeMap<String, String>>,
    /// Source identity key (used for deterministic document ID derivation).
    pub(crate) source_id: String,
}

impl fmt::Debug for RestoreDocumentSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RestoreDocumentSpec")
            .field("folder_id", &self.folder_id)
            .field("kind", &self.kind)
            .field("fields_count", &self.fields.len())
            .field("rows_count", &self.rows.len())
            .field("source_id", &self.source_id)
            .finish()
    }
}

/// Snapshot of a pulled document needed by matrix-secrets export.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct ExportSecretDocument {
    /// Document kind (`env_file`, `passcode`, etc.).
    pub(crate) kind: String,
    /// Projected structured fields.
    pub(crate) fields: BTreeMap<String, String>,
    /// Ordered row maps.
    pub(crate) rows: Vec<BTreeMap<String, String>>,
}

impl fmt::Debug for ExportSecretDocument {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportSecretDocument")
            .field("kind", &self.kind)
            .field("fields_count", &self.fields.len())
            .field("rows_count", &self.rows.len())
            .finish()
    }
}

/// Result of converting a synced Tearleads document into an exported secret file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SecretFileResult {
    /// Converted from an `env_file` document.
    EnvFile(MatrixSecretsOutputFile),
    /// Converted from a `passcode` document with `Contents` or `Contents (base64)`.
    Passcode(MatrixSecretsOutputFile),
    /// Document is neither a `.env` file nor a file passcode; skipped silently.
    NotAFile,
    /// Document belongs to this export but has an error the user must fix.
    Unwritable {
        /// File name (may be blank).
        name: String,
        /// Human-readable problem description.
        problem: String,
    },
}

/// Maps one matrix-secrets file into a Tearleads document specification.
#[must_use]
pub(crate) fn secret_document_from_file(
    folder_id: &str,
    file: &MatrixSecretsFile,
) -> RestoreDocumentSpec {
    match &file.content {
        MatrixSecretsFileContent::Env(text) => {
            let mut fields = BTreeMap::new();
            let _ = fields.insert(ENV_FILE_NAME_FIELD.to_owned(), file.name.clone());
            let rows = parse_env_file_text(text)
                .into_iter()
                .map(|var| {
                    let mut row = BTreeMap::new();
                    let _ = row.insert(ENV_FILE_VARIABLE_KEY_FIELD.to_owned(), var.key);
                    let _ = row.insert(ENV_FILE_VARIABLE_VALUE_FIELD.to_owned(), var.value);
                    row
                })
                .collect();
            RestoreDocumentSpec {
                folder_id: folder_id.to_owned(),
                kind: ENV_FILE_DOCUMENT_KIND.to_owned(),
                fields,
                rows,
                source_id: file.path.clone(),
            }
        }
        MatrixSecretsFileContent::Text(text) => {
            build_file_passcode(folder_id, file, CONTENTS_ATTRIBUTE, text.clone())
        }
        MatrixSecretsFileContent::Binary(bytes) => build_file_passcode(
            folder_id,
            file,
            BASE64_CONTENTS_ATTRIBUTE,
            encode_canonical_base64(bytes),
        ),
    }
}

fn build_file_passcode(
    folder_id: &str,
    file: &MatrixSecretsFile,
    attr_name: &str,
    attr_value: String,
) -> RestoreDocumentSpec {
    let mut fields = BTreeMap::new();
    let _ = fields.insert("title".to_owned(), file.name.clone());
    let _ = fields.insert(
        "sourceId".to_owned(),
        format!("matrix-secrets:{}", file.path),
    );
    if !file.modified_at.is_empty() {
        let _ = fields.insert("sourceModifiedAt".to_owned(), file.modified_at.clone());
    }
    let mut row = BTreeMap::new();
    let _ = row.insert(
        PASSCODE_ATTRIBUTE_NAME_FIELD.to_owned(),
        attr_name.to_owned(),
    );
    let _ = row.insert(
        PASSCODE_ATTRIBUTE_PROTECTED_FIELD.to_owned(),
        PASSCODE_ATTRIBUTE_PROTECTED.to_owned(),
    );
    let _ = row.insert(PASSCODE_ATTRIBUTE_VALUE_FIELD.to_owned(), attr_value);
    RestoreDocumentSpec {
        folder_id: folder_id.to_owned(),
        kind: PASSCODE_DOCUMENT_KIND.to_owned(),
        fields,
        rows: vec![row],
        source_id: file.path.clone(),
    }
}

/// Converts a synced document back into an output file (or skipped/problem).
#[must_use]
pub(crate) fn secret_file_from_document(doc: &ExportSecretDocument) -> SecretFileResult {
    if doc.kind == ENV_FILE_DOCUMENT_KIND {
        return env_file_from_document(doc);
    }
    if doc.kind == PASSCODE_DOCUMENT_KIND {
        return passcode_file_from_document(doc);
    }
    SecretFileResult::NotAFile
}

fn env_file_from_document(doc: &ExportSecretDocument) -> SecretFileResult {
    let name = doc
        .fields
        .get(ENV_FILE_NAME_FIELD)
        .cloned()
        .unwrap_or_default();
    if name.trim().is_empty() {
        return SecretFileResult::Unwritable {
            name,
            problem: "the .env file has no file name".to_owned(),
        };
    }
    let mut text = String::new();
    let mut problems = Vec::new();
    for row in &doc.rows {
        let key = row
            .get(ENV_FILE_VARIABLE_KEY_FIELD)
            .map_or("", String::as_str);
        let value = row
            .get(ENV_FILE_VARIABLE_VALUE_FIELD)
            .map_or("", String::as_str);
        if key.is_empty() && value.is_empty() {
            continue;
        }
        match format_env_file_line(key, value) {
            EnvFileLine::Line(line) => {
                text.push_str(&line);
                text.push('\n');
            }
            EnvFileLine::Problem(problem) => problems.push(problem),
        }
    }
    if !problems.is_empty() {
        return SecretFileResult::Unwritable {
            name,
            problem: problems.join("; "),
        };
    }
    SecretFileResult::EnvFile(MatrixSecretsOutputFile {
        name,
        content: MatrixSecretsOutputContent::Text(text),
    })
}

fn decode_whitespace_tolerant_canonical_base64(text: &str) -> Option<Vec<u8>> {
    let compact: String = text.chars().filter(|ch| !ch.is_whitespace()).collect();
    if compact.is_empty() {
        return Some(Vec::new());
    }
    decode_canonical_base64(&compact)
}

fn passcode_file_from_document(doc: &ExportSecretDocument) -> SecretFileResult {
    let contents_row = doc.rows.iter().find(|row| {
        matches!(
            row.get(PASSCODE_ATTRIBUTE_NAME_FIELD).map(String::as_str),
            Some(CONTENTS_ATTRIBUTE | BASE64_CONTENTS_ATTRIBUTE)
        )
    });
    let Some(row) = contents_row else {
        return SecretFileResult::NotAFile;
    };
    let name = doc.fields.get("title").cloned().unwrap_or_default();
    if name.trim().is_empty() {
        return SecretFileResult::Unwritable {
            name,
            problem: "the passcode has no title to name its file".to_owned(),
        };
    }
    let value = row
        .get(PASSCODE_ATTRIBUTE_VALUE_FIELD)
        .map_or("", String::as_str);
    if row.get(PASSCODE_ATTRIBUTE_NAME_FIELD).map(String::as_str) == Some(CONTENTS_ATTRIBUTE) {
        return SecretFileResult::Passcode(MatrixSecretsOutputFile {
            name,
            content: MatrixSecretsOutputContent::Text(value.to_owned()),
        });
    }
    match decode_whitespace_tolerant_canonical_base64(value) {
        Some(bytes) => SecretFileResult::Passcode(MatrixSecretsOutputFile {
            name,
            content: MatrixSecretsOutputContent::Binary(bytes),
        }),
        None => SecretFileResult::Unwritable {
            name,
            problem: format!("its {BASE64_CONTENTS_ATTRIBUTE} is not base64"),
        },
    }
}
