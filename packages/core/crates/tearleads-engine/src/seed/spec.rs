//! Continuity schema v8 dataset types, manifest verification, and
//! target-neutral [`SeedAssetSource`] trait (no `std::fs` dependency so both
//! `wasm32` browsers and native CLI hosts share one asset loader).

use tearleads_core::canonical::StringSet;
use zeroize::Zeroizing;

use super::SeedError;
use super::deterministic::{seed_digest_bytes, seed_digest_str};
use super::ordered_json::{OrderedFields, OrderedJson};
use super::spec_decode::{decode_seed_spec, parse_manifest_entries};
use super::validate::{is_valid_asset_name, validate_seed_spec_json};

/// Supported Continuity seed specification schema version.
pub const CONTINUITY_SCHEMA_VERSION: u32 = 8;

/// Target-neutral byte reader for Continuity genesis assets (`manifest.json`,
/// `tearleads/seed.json`, `tearleads/expectations.json`, and fixture files).
///
/// Native hosts implement this over `std::fs`; browser/WASM hosts implement it
/// over same-origin `fetch` or bundled assets; tests use [`MemoryAssetSource`].
pub trait SeedAssetSource {
    /// Reads the raw bytes at `relative_path` (e.g. `"manifest.json"`,
    /// `"tearleads/seed.json"`, `"tearleads/photo.jpg"`).
    ///
    /// # Errors
    /// Returns [`SeedError::Asset`] if the asset is missing or unreadable.
    fn read_path(&mut self, relative_path: &str) -> Result<Vec<u8>, SeedError>;
}

/// Simple in-memory [`SeedAssetSource`] backed by a map of relative paths to bytes.
#[derive(Debug, Clone, Default)]
pub struct MemoryAssetSource {
    files: tearleads_core::canonical::StringMap<Vec<u8>>,
}

impl MemoryAssetSource {
    /// Creates an empty in-memory asset source.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            files: tearleads_core::canonical::StringMap::new(),
        }
    }

    /// Inserts or replaces bytes at `relative_path`.
    pub fn insert(&mut self, relative_path: impl Into<String>, bytes: impl Into<Vec<u8>>) {
        let _ = self.files.insert(relative_path.into(), bytes.into());
    }

    /// Builds a valid `manifest.json` from all currently inserted `tearleads/*`
    /// entries and inserts it into this source (helper for tests & fixtures).
    pub fn build_and_insert_manifest(&mut self) {
        let mut entries = Vec::new();
        for (path, bytes) in &self.files {
            if path.starts_with("tearleads/") {
                entries.push(OrderedJson::Object(vec![
                    ("path".to_owned(), OrderedJson::String(path.clone())),
                    ("bytes".to_owned(), OrderedJson::Uint(bytes.len() as u64)),
                    (
                        "sha256".to_owned(),
                        OrderedJson::String(seed_digest_bytes(bytes)),
                    ),
                ]));
            }
        }
        let manifest = OrderedJson::Object(vec![("files".to_owned(), OrderedJson::Array(entries))]);
        self.insert("manifest.json", manifest.to_json_string().into_bytes());
    }
}

impl SeedAssetSource for MemoryAssetSource {
    fn read_path(&mut self, relative_path: &str) -> Result<Vec<u8>, SeedError> {
        self.files
            .get(relative_path)
            .cloned()
            .ok_or_else(|| SeedError::Asset(format!("Missing seed asset: {relative_path}")))
    }
}

/// One entry in Continuity's `manifest.json` `files` array.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedManifestEntry {
    /// Relative path inside the genesis root (e.g. `"tearleads/seed.json"`).
    pub path: String,
    /// Expected exact byte length.
    pub bytes: u64,
    /// Expected lowercase 64-hex SHA-256 digest.
    pub sha256: String,
}

/// Verified Continuity assets returned by [`load_continuity_assets`].
#[derive(Debug, Clone, PartialEq)]
pub struct LoadedContinuityAssets {
    /// Parsed and validated schema-v8 seed specification.
    pub spec: SeedSpec,
    /// Verified manifest entries used to validate subsequent attachment reads.
    pub manifest_entries: Vec<SeedManifestEntry>,
    /// Lowercase SHA-256 hex digest of `tearleads/seed.json`.
    pub seed_sha256: String,
    /// Lowercase SHA-256 hex digest of `JSON.stringify([seedSha256, ...attachmentDigests])`.
    pub dataset_sha256: String,
    /// Lowercase SHA-256 hex digest of `tearleads/expectations.json`.
    pub expectations_sha256: String,
}

impl LoadedContinuityAssets {
    /// Reads and verifies a single attachment file under `tearleads/<name>`
    /// against `self.manifest_entries`.
    ///
    /// # Errors
    /// Returns [`SeedError::Asset`] on invalid name or manifest mismatch.
    pub fn read_attachment<A: SeedAssetSource + ?Sized>(
        &self,
        source: &mut A,
        name: &str,
    ) -> Result<Vec<u8>, SeedError> {
        verify_and_read_asset(source, &self.manifest_entries, name)
    }
}

/// Contact avatar reference (`Pick<SeedAttachment, "file" | "mimeType">`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedContactAvatar {
    /// Fixture filename.
    pub file: String,
    /// MIME type.
    pub mime_type: String,
}

/// Declarative Continuity contact entry (`SeedContact`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedContact {
    /// Stable Continuity character ID referenced by groups and additions.
    pub id: String,
    /// Optional contact portrait avatar.
    pub avatar: Option<SeedContactAvatar>,
    /// Contact structured fields in original JSON key order.
    pub fields: OrderedFields,
    /// Optional contact rows (e.g. `postalAddress`), each preserving key order.
    pub rows: Option<Vec<OrderedFields>>,
}

/// Declarative Continuity note entry (`SeedNote`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedNote {
    /// Full note body text (title derived from first non-empty line).
    pub text: String,
}

/// Declarative Continuity attachment entry (`SeedAttachment`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedAttachment {
    /// Fixture file name (local filename only, no path separators).
    pub file: String,
    /// MIME type.
    pub mime_type: String,
    /// Optional named slot for slotted document kinds.
    pub slot: Option<String>,
    /// Whether this attachment is the document's selected avatar photo.
    pub avatar: bool,
}

/// Declarative non-note document entry (`SeedFile`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedFile {
    /// Registered non-note document kind.
    pub kind: String,
    /// Optional structured fields in original JSON key order.
    pub fields: Option<OrderedFields>,
    /// Declared attachments.
    pub attachments: Vec<SeedAttachment>,
    /// Optional structured rows (allowed only for `ROW_KINDS`).
    pub rows: Option<Vec<OrderedFields>>,
    /// Optional plain-text body (allowed only for `TEXT_KINDS`, e.g. `json_file`).
    pub text: Option<String>,
}

/// Declarative organization group (`SeedGroup`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedGroup {
    /// Group display name (cannot collide with built-in `admins`/`members`).
    pub name: String,
    /// Member contact IDs.
    pub members: Vec<String>,
}

/// Collaborative line appended to a folder note by a group member (`SeedNoteAddition`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedNoteAddition {
    /// Author's Continuity contact ID.
    pub author: String,
    /// Line(s) to append.
    pub text: String,
}

/// Folder note (`SeedFolderNote`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedFolderNote {
    /// Owner's initial note text.
    pub text: String,
    /// Subsequent member additions in order.
    pub additions: Vec<SeedNoteAddition>,
}

/// Collaborative structured field/row addition to a folder file (`SeedFileAddition`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedFileAddition {
    /// Author's Continuity contact ID.
    pub author: String,
    /// Optional structured fields to set.
    pub fields: Option<OrderedFields>,
    /// Optional rows to append.
    pub rows: Option<Vec<OrderedFields>>,
}

/// Folder file (`SeedFolderFile`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedFolderFile {
    /// Owner's initial file fixture.
    pub file: SeedFile,
    /// Subsequent member additions in order.
    pub additions: Vec<SeedFileAddition>,
}

/// Access level granted to a group on a Continuity folder (`SeedFolderAccess`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeedFolderAccess {
    /// Read-only access (`"read"`).
    Read,
    /// Read-write access (`"write"`).
    Write,
}

impl SeedFolderAccess {
    /// Canonical wire access string (`"read"` or `"write"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
        }
    }
}

/// Explicit group grant declared on a folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedFolderGrant {
    /// Group name from `spec.groups`.
    pub group: String,
    /// Granted access level.
    pub access: SeedFolderAccess,
}

/// Relative date specification for seeded calendar events (`SeedCalendarDateSpec`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeedCalendarDateSpec {
    /// Relative offset in days (`-365..=365`) from the reference date.
    OffsetDays {
        /// Signed day offset.
        days: i32,
    },
    /// Fixed day of month (`1..=28`) with optional month offset (`-12..=12`).
    MonthDay {
        /// Day of month (`1..=28`).
        day: u32,
        /// Optional month offset (`-12..=12`).
        month_offset: Option<i32>,
    },
    /// First occurrence of `weekday` (`0` = Sun .. `6` = Sat) in target month.
    FirstWeekdayOfMonth {
        /// Target UTC weekday (`0..=6`).
        weekday: u32,
        /// Optional month offset (`-12..=12`).
        month_offset: Option<i32>,
    },
}

/// Declarative calendar event (`SeedCalendarEvent`).
#[derive(Debug, Clone, PartialEq)]
pub struct SeedCalendarEvent {
    /// Event display title.
    pub title: String,
    /// Relative start date specification.
    pub start: SeedCalendarDateSpec,
    /// Optional multi-day span (`0..=31`).
    pub duration_days: Option<u32>,
    /// Optional explicit all-day flag.
    pub all_day: Option<bool>,
    /// Optional start clock time (`HH:MM`).
    pub start_time: Option<String>,
    /// Optional end clock time (`HH:MM`).
    pub end_time: Option<String>,
    /// Optional event location.
    pub location: Option<String>,
    /// Optional event notes.
    pub notes: Option<String>,
    /// Optional recurrence cadence.
    pub repeat: Option<String>,
    /// Optional recurrence interval (`1..=999`).
    pub repeat_interval: Option<u32>,
    /// Raw `OrderedJson` event object preserved for bit-exact `continuitySeedTag`.
    pub raw_json: OrderedJson,
}

/// Declarative calendar document (`SeedCalendar`).
#[derive(Debug, Clone, PartialEq)]
pub struct SeedCalendar {
    /// Calendar display name.
    pub name: String,
    /// Optional description.
    pub description: Option<String>,
    /// Valid calendar color identifier.
    pub color: String,
    /// Valid IANA time zone identifier.
    pub time_zone: String,
    /// Non-empty list of declarative events.
    pub events: Vec<SeedCalendarEvent>,
}

/// Declarative folder under the account root or a parent folder (`SeedFolder`).
#[derive(Debug, Clone, PartialEq)]
pub struct SeedFolder {
    /// Plain folder name (trimmed, non-empty, no `'/'`).
    pub name: String,
    /// Explicit group grants.
    pub grants: Vec<SeedFolderGrant>,
    /// Folder notes.
    pub notes: Vec<SeedFolderNote>,
    /// Folder files.
    pub files: Vec<SeedFolderFile>,
    /// Folder calendars.
    pub calendars: Vec<SeedCalendar>,
    /// Nested child folders inheriting ancestor grants.
    pub folders: Vec<Self>,
}

/// Top-level Continuity schema-v8 seed specification (`SeedSpec`).
#[derive(Clone, PartialEq)]
pub struct SeedSpec {
    /// Must be `8`.
    pub schema_version: u32,
    /// Identity BIP-39 seed phrase for the seeded account (zeroized on drop).
    pub identity_seed_phrase: Zeroizing<String>,
    /// Top-level contacts seeded into the Contacts system container.
    pub contacts: Vec<SeedContact>,
    /// Top-level notes seeded into the personal root.
    pub notes: Vec<SeedNote>,
    /// Top-level non-note files seeded into the personal root.
    pub files: Vec<SeedFile>,
    /// Organization groups provisioned when `--roster` is requested.
    pub groups: Vec<SeedGroup>,
    /// Top-level folders created under the personal root.
    pub folders: Vec<SeedFolder>,
}

impl std::fmt::Debug for SeedSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedSpec")
            .field("schema_version", &self.schema_version)
            .field("identity_seed_phrase", &"<redacted>")
            .field("contacts", &self.contacts)
            .field("notes", &self.notes)
            .field("files", &self.files)
            .field("groups", &self.groups)
            .field("folders", &self.folders)
            .finish()
    }
}

/// Parses and validates a Continuity schema-v8 `seed.json` UTF-8 string.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] on malformed JSON or any schema/semantic violation.
pub fn parse_seed_spec_json(json_str: &str) -> Result<SeedSpec, SeedError> {
    let parsed = OrderedJson::parse(json_str)?;
    validate_seed_spec_json(&parsed)?;
    decode_seed_spec(&parsed)
}

/// Loads and verifies `manifest.json`, `tearleads/seed.json`, referenced
/// attachment digests, and `tearleads/expectations.json` from `source`,
/// matching `loadContinuityAssetsFromReader` in `continuityAssets.ts`.
///
/// # Errors
/// Returns [`SeedError::Asset`] or [`SeedError::InvalidSpec`] if any manifest
/// entry is missing, duplicated, size-mismatched, hash-mismatched, or invalid.
pub fn load_continuity_assets<A: SeedAssetSource + ?Sized>(
    source: &mut A,
) -> Result<LoadedContinuityAssets, SeedError> {
    let manifest_bytes = source.read_path("manifest.json")?;
    let manifest_text = std::str::from_utf8(&manifest_bytes)
        .map_err(|err| SeedError::Asset(format!("Invalid UTF-8 in manifest.json: {err}")))?;
    let manifest_json = OrderedJson::parse(manifest_text)?;
    let manifest_entries = parse_manifest_entries(&manifest_json)?;

    let seed_bytes = verify_and_read_asset(source, &manifest_entries, "seed.json")?;
    let seed_text = std::str::from_utf8(&seed_bytes)
        .map_err(|err| SeedError::InvalidSpec(format!("Invalid UTF-8 in seed.json: {err}")))?;
    let spec = parse_seed_spec_json(seed_text)?;

    // Preserve exact TS insertion order & scope for `datasetSha256` parity.
    let mut seen_names = StringSet::new();
    let mut ordered_names = Vec::new();
    let mut push_name = |name: &str| {
        if seen_names.insert(name.to_owned()) {
            ordered_names.push(name.to_owned());
        }
    };
    for contact in &spec.contacts {
        if let Some(ref avatar) = contact.avatar {
            push_name(&avatar.file);
        }
    }
    for file in &spec.files {
        for att in &file.attachments {
            push_name(&att.file);
        }
    }
    for folder in &spec.folders {
        for folder_file in &folder.files {
            for att in &folder_file.file.attachments {
                push_name(&att.file);
            }
        }
    }

    let seed_sha256 = seed_digest_bytes(&seed_bytes);
    let mut digests = Vec::with_capacity(1 + ordered_names.len());
    digests.push(OrderedJson::String(seed_sha256.clone()));
    for name in &ordered_names {
        let bytes = verify_and_read_asset(source, &manifest_entries, name)?;
        digests.push(OrderedJson::String(seed_digest_bytes(&bytes)));
    }
    let expectations_bytes = verify_and_read_asset(source, &manifest_entries, "expectations.json")?;

    Ok(LoadedContinuityAssets {
        spec,
        manifest_entries,
        seed_sha256,
        dataset_sha256: seed_digest_str(&OrderedJson::Array(digests).to_json_string()),
        expectations_sha256: seed_digest_bytes(&expectations_bytes),
    })
}

/// Reads and verifies `tearleads/<name>` against `manifest_entries`.
///
/// # Errors
/// Returns [`SeedError::Asset`] on invalid filename, missing/duplicate manifest
/// entry, byte length mismatch, or SHA-256 mismatch.
pub fn verify_and_read_asset<A: SeedAssetSource + ?Sized>(
    source: &mut A,
    manifest_entries: &[SeedManifestEntry],
    name: &str,
) -> Result<Vec<u8>, SeedError> {
    if !is_valid_asset_name(name) {
        return Err(SeedError::Asset(format!("Invalid seed asset name: {name}")));
    }
    let target_path = format!("tearleads/{name}");
    let matching: Vec<&SeedManifestEntry> = manifest_entries
        .iter()
        .filter(|entry| entry.path == target_path)
        .collect();
    let Some(entry) = matching.first() else {
        return Err(SeedError::Asset(format!(
            "Continuity manifest mismatch: {name}"
        )));
    };
    if matching.len() != 1 {
        return Err(SeedError::Asset(format!(
            "Continuity manifest mismatch: {name}"
        )));
    }
    let bytes = source.read_path(&target_path)?;
    if entry.bytes != (bytes.len() as u64) || entry.sha256 != seed_digest_bytes(&bytes) {
        return Err(SeedError::Asset(format!(
            "Continuity manifest mismatch: {name}"
        )));
    }
    Ok(bytes)
}
