//! Bidirectional mapping between `KeePass` entries/groups and Tearleads
//! `passcode` documents (`passcodeFromEntry.ts`, `entryFromPasscode.ts`,
//! and `exportTree.ts` parity).

use std::collections::BTreeMap;
use std::fmt;

use tearleads_core::keying::base64::encode_canonical_base64;

use crate::keepass::crypto::hex_nibble;
use crate::keepass::kdbx_time::{
    civil_from_days, days_from_civil, is_valid_non_empty_keepass_uuid, parse_iso_to_unix_secs,
};
use crate::keepass::{KeepassCustomField, KeepassEntry, KeepassOutputEntry, KeepassOutputGroup};
use crate::secrets::documents::{
    PASSCODE_ATTRIBUTE_NAME_FIELD, PASSCODE_ATTRIBUTE_PROTECTED,
    PASSCODE_ATTRIBUTE_PROTECTED_FIELD, PASSCODE_ATTRIBUTE_VALUE_FIELD, PASSCODE_DOCUMENT_KIND,
    RestoreDocumentSpec,
};

/// Custom field name `KeePassXC` uses for TOTP URIs.
pub(crate) const KEEPASS_OTP_FIELD: &str = "otp";
/// `sourceId` prefix for entries restored from `KeePass`.
pub(crate) const KEEPASS_SOURCE_PREFIX: &str = "keepass:";

/// Converts a Tearleads UUID string (`8-4-4-4-12` hex) to a canonical base64
/// 16-byte `KeePass` UUID.
#[must_use]
pub(crate) fn keepass_uuid_from_tearleads_id(id: Option<&str>) -> Option<String> {
    let raw = id?;
    let bytes = raw.as_bytes();
    if bytes.len() != 36
        || bytes.get(8) != Some(&b'-')
        || bytes.get(13) != Some(&b'-')
        || bytes.get(18) != Some(&b'-')
        || bytes.get(23) != Some(&b'-')
    {
        return None;
    }
    let hex: String = raw.chars().filter(|&c| c != '-').collect();
    if hex.len() != 32 {
        return None;
    }
    let mut out = [0_u8; 16];
    let hb = hex.as_bytes();
    for (idx, slot) in out.iter_mut().enumerate() {
        let hi = hex_nibble(*hb.get(idx * 2)?)?;
        let lo = hex_nibble(*hb.get(idx * 2 + 1)?)?;
        *slot = (hi << 4) | lo;
    }
    Some(encode_canonical_base64(&out))
}

fn restored_keepass_uuid(source_id: &str) -> Option<String> {
    let id = source_id.strip_prefix(KEEPASS_SOURCE_PREFIX)?;
    is_valid_non_empty_keepass_uuid(id).then(|| id.to_owned())
}

fn is_valid_date_only(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return false;
    }
    let (Some(y_s), Some(m_s), Some(d_s)) = (value.get(0..4), value.get(5..7), value.get(8..10))
    else {
        return false;
    };
    if !y_s.bytes().all(|b| b.is_ascii_digit())
        || !m_s.bytes().all(|b| b.is_ascii_digit())
        || !d_s.bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    let (Ok(year), Ok(month), Ok(day)) =
        (y_s.parse::<i64>(), m_s.parse::<u32>(), d_s.parse::<u32>())
    else {
        return false;
    };
    days_from_civil(year, month, day).is_some()
}

/// Converts a UTC ISO-8601 expiry timestamp into a `YYYY-MM-DD` date string
/// (returning empty when outside years `0001..=9999`).
#[must_use]
pub(crate) fn expiration_date_from_iso(expires_at: Option<&str>) -> String {
    let Some(raw) = expires_at else {
        return String::new();
    };
    let Some(secs) = parse_iso_to_unix_secs(raw) else {
        return String::new();
    };
    let days = secs.div_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    if !(1..=9999).contains(&year) {
        return String::new();
    }
    format!("{year:04}-{month:02}-{day:02}")
}

/// Maps one [`KeepassEntry`] onto a Tearleads `passcode` [`RestoreDocumentSpec`].
#[must_use]
pub(crate) fn passcode_from_entry(folder_id: &str, entry: &KeepassEntry) -> RestoreDocumentSpec {
    let otp_idx = entry
        .custom_fields
        .iter()
        .position(|f| f.name == KEEPASS_OTP_FIELD);
    let otp_val = otp_idx
        .and_then(|idx| entry.custom_fields.get(idx))
        .map_or("", |f| f.value.as_str());

    let mut fields = BTreeMap::new();
    let pairs = [
        ("title", entry.title.as_str()),
        ("username", entry.username.as_str()),
        ("password", entry.password.as_str()),
        ("url", entry.url.as_str()),
        ("notes", entry.notes.as_str()),
        ("otp", otp_val),
    ];
    for (k, v) in pairs {
        if !v.is_empty() {
            let _ = fields.insert(k.to_owned(), v.to_owned());
        }
    }
    let tags = entry.tags.join(", ");
    if !tags.is_empty() {
        let _ = fields.insert("tags".to_owned(), tags);
    }
    let exp = expiration_date_from_iso(entry.expires_at.as_deref());
    if !exp.is_empty() {
        let _ = fields.insert("expirationDate".to_owned(), exp);
    }
    let _ = fields.insert(
        "sourceId".to_owned(),
        format!("{KEEPASS_SOURCE_PREFIX}{}", entry.id),
    );
    if let Some(created) = entry.created_at.as_deref().filter(|s| !s.is_empty()) {
        let _ = fields.insert("sourceCreatedAt".to_owned(), created.to_owned());
    }
    if let Some(modified) = entry.modified_at.as_deref().filter(|s| !s.is_empty()) {
        let _ = fields.insert("sourceModifiedAt".to_owned(), modified.to_owned());
    }

    let mut rows = Vec::new();
    for (idx, field) in entry.custom_fields.iter().enumerate() {
        if Some(idx) == otp_idx {
            continue;
        }
        let mut row = BTreeMap::new();
        let _ = row.insert(PASSCODE_ATTRIBUTE_NAME_FIELD.to_owned(), field.name.clone());
        let _ = row.insert(
            PASSCODE_ATTRIBUTE_VALUE_FIELD.to_owned(),
            field.value.clone(),
        );
        if field.protected {
            let _ = row.insert(
                PASSCODE_ATTRIBUTE_PROTECTED_FIELD.to_owned(),
                PASSCODE_ATTRIBUTE_PROTECTED.to_owned(),
            );
        }
        rows.push(row);
    }

    RestoreDocumentSpec {
        folder_id: folder_id.to_owned(),
        kind: PASSCODE_DOCUMENT_KIND.to_owned(),
        fields,
        rows,
        source_id: entry.id.clone(),
    }
}

/// Pulled document snapshot used to export a folder subtree to `KeePass`.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct ExportPasscodeDocument {
    /// Server document UUID.
    pub(crate) document_id: Option<String>,
    /// Stored document kind.
    pub(crate) kind: String,
    /// Projected display title (for error messages).
    pub(crate) title: String,
    /// Projected structured fields.
    pub(crate) fields: BTreeMap<String, String>,
    /// Ordered attribute rows.
    pub(crate) rows: Vec<BTreeMap<String, String>>,
    /// Number of attachments on this document.
    pub(crate) attachment_count: usize,
}

impl fmt::Debug for ExportPasscodeDocument {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportPasscodeDocument")
            .field("document_id", &self.document_id)
            .field("kind", &self.kind)
            .field("title", &self.title)
            .field("fields_count", &self.fields.len())
            .field("rows_count", &self.rows.len())
            .field("attachment_count", &self.attachment_count)
            .finish()
    }
}

/// Result of mapping one passcode document to a [`KeepassOutputEntry`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PasscodeEntryResult {
    /// Successfully mapped `KeePass` entry.
    Entry(Box<KeepassOutputEntry>),
    /// Unwritable field or invalid protected flag.
    Unwritable(String),
}

/// Maps a Tearleads `passcode` document onto a [`KeepassOutputEntry`], the
/// inverse of [`passcode_from_entry`].
#[must_use]
pub(crate) fn entry_from_passcode(doc: &ExportPasscodeDocument) -> PasscodeEntryResult {
    let field = |k: &str| doc.fields.get(k).map_or("", String::as_str);
    let exp_date = field("expirationDate");
    let expires_at = if exp_date.is_empty() {
        None
    } else if !is_valid_date_only(exp_date) {
        return PasscodeEntryResult::Unwritable(
            "its expiry date is not a YYYY-MM-DD date".to_owned(),
        );
    } else {
        Some(format!("{exp_date}T23:59:59.000Z"))
    };

    for row in &doc.rows {
        let flag = row
            .get(PASSCODE_ATTRIBUTE_PROTECTED_FIELD)
            .map_or("", String::as_str);
        if !flag.is_empty() && flag != PASSCODE_ATTRIBUTE_PROTECTED {
            let name = row
                .get(PASSCODE_ATTRIBUTE_NAME_FIELD)
                .map_or("", String::as_str);
            return PasscodeEntryResult::Unwritable(format!(
                "its attribute \"{name}\" is marked protected as \"{flag}\", not \"{PASSCODE_ATTRIBUTE_PROTECTED}\" or blank"
            ));
        }
    }

    let mut custom_fields = Vec::new();
    let otp = field("otp");
    if !otp.is_empty() {
        custom_fields.push(KeepassCustomField {
            name: KEEPASS_OTP_FIELD.to_owned(),
            value: otp.to_owned(),
            protected: true,
        });
    }
    for row in &doc.rows {
        let name = row
            .get(PASSCODE_ATTRIBUTE_NAME_FIELD)
            .map_or("", String::as_str);
        let value = row
            .get(PASSCODE_ATTRIBUTE_VALUE_FIELD)
            .map_or("", String::as_str);
        if name.is_empty() && value.is_empty() {
            continue;
        }
        let protected = row
            .get(PASSCODE_ATTRIBUTE_PROTECTED_FIELD)
            .map(String::as_str)
            == Some(PASSCODE_ATTRIBUTE_PROTECTED);
        custom_fields.push(KeepassCustomField {
            name: name.to_owned(),
            value: value.to_owned(),
            protected,
        });
    }

    let source_id = field("sourceId");
    let id = restored_keepass_uuid(source_id)
        .or_else(|| keepass_uuid_from_tearleads_id(doc.document_id.as_deref()));
    let created_at = {
        let s = field("sourceCreatedAt");
        (!s.is_empty()).then(|| s.to_owned())
    };
    let tags = field("tags")
        .split([',', ';'])
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .collect();

    PasscodeEntryResult::Entry(Box::new(KeepassOutputEntry {
        id,
        title: field("title").to_owned(),
        username: field("username").to_owned(),
        password: field("password").to_owned(),
        url: field("url").to_owned(),
        notes: field("notes").to_owned(),
        tags,
        expires_at,
        created_at,
        custom_fields,
    }))
}

/// Summary counters for `export-keepass`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct KeepassExportCounts {
    /// Exported folders (including root).
    pub(crate) folders: usize,
    /// Exported passcode documents.
    pub(crate) passcodes: usize,
    /// Non-passcode documents skipped.
    pub(crate) not_passcodes: usize,
    /// Attachments on exported passcodes (not exported yet).
    pub(crate) attachments: usize,
}

/// Built `KeePass` group tree plus tallies and unwritable-passcode problems.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BuiltKeepassExport {
    /// Root output group.
    pub(crate) root: KeepassOutputGroup,
    /// Summary counters.
    pub(crate) counts: KeepassExportCounts,
    /// Unwritable passcode error lines (`path: problem.`).
    pub(crate) problems: Vec<String>,
}

/// Node descriptor for building a `KeePass` export tree from synced containers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExportFolderNode {
    /// Container ID.
    pub(crate) id: String,
    /// Parent container ID.
    pub(crate) parent_id: Option<String>,
    /// Container display name.
    pub(crate) name: String,
}

/// Converts a parent-first container subtree and per-folder documents into a
/// [`BuiltKeepassExport`].
pub(crate) fn build_keepass_export_tree(
    subtree: &[ExportFolderNode],
    documents_by_folder: &BTreeMap<String, Vec<ExportPasscodeDocument>>,
) -> Option<BuiltKeepassExport> {
    let top = subtree.first()?;
    let mut counts = KeepassExportCounts::default();
    let mut problems = Vec::new();
    let root = build_group_node(
        top,
        "",
        subtree,
        documents_by_folder,
        &mut counts,
        &mut problems,
    );
    Some(BuiltKeepassExport {
        root,
        counts,
        problems,
    })
}

fn build_group_node(
    node: &ExportFolderNode,
    rel_path: &str,
    subtree: &[ExportFolderNode],
    documents_by_folder: &BTreeMap<String, Vec<ExportPasscodeDocument>>,
    counts: &mut KeepassExportCounts,
    problems: &mut Vec<String>,
) -> KeepassOutputGroup {
    counts.folders = counts.folders.saturating_add(1);
    let mut entries = Vec::new();
    if let Some(docs) = documents_by_folder.get(&node.id) {
        for doc in docs {
            if doc.kind != PASSCODE_DOCUMENT_KIND {
                counts.not_passcodes = counts.not_passcodes.saturating_add(1);
                continue;
            }
            match entry_from_passcode(doc) {
                PasscodeEntryResult::Entry(entry) => {
                    counts.passcodes = counts.passcodes.saturating_add(1);
                    counts.attachments = counts.attachments.saturating_add(doc.attachment_count);
                    entries.push(*entry);
                }
                PasscodeEntryResult::Unwritable(problem) => {
                    let at = if rel_path.is_empty() {
                        doc.title.clone()
                    } else {
                        format!("{rel_path}/{}", doc.title)
                    };
                    problems.push(format!("{at}: {problem}."));
                }
            }
        }
    }
    let groups = subtree
        .iter()
        .filter(|child| child.parent_id.as_deref() == Some(node.id.as_str()))
        .map(|child| {
            let next_path = if rel_path.is_empty() {
                child.name.clone()
            } else {
                format!("{rel_path}/{}", child.name)
            };
            build_group_node(
                child,
                &next_path,
                subtree,
                documents_by_folder,
                counts,
                problems,
            )
        })
        .collect();
    KeepassOutputGroup {
        id: keepass_uuid_from_tearleads_id(Some(&node.id)),
        name: node.name.clone(),
        groups,
        entries,
    }
}
