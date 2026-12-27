//! Continuity schema v10 dataset types, manifest verification, and
//! target-neutral [`SeedAssetSource`] trait (no `std::fs` dependency so both
//! `wasm32` browsers and native CLI hosts share one asset loader).

use zeroize::Zeroizing;

use super::SeedError;
use super::deterministic::seed_digest_bytes;
use super::ordered_json::{OrderedFields, OrderedJson};
pub use super::spec_load::{load_continuity_assets, parse_seed_spec_json, verify_and_read_asset};

/// Supported Continuity seed specification schema version.
pub const CONTINUITY_SCHEMA_VERSION: u32 = 10;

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
    /// Parsed and validated schema-v10 seed specification.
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
    /// Additional contact gallery photos stored in `contact-photos:<item>`.
    pub photos: Vec<SeedContactAvatar>,
    /// Contact structured fields in original JSON key order.
    pub fields: OrderedFields,
    /// Optional contact rows (e.g. `postalAddress`), each preserving key order.
    pub rows: Option<Vec<OrderedFields>>,
}

/// Declarative Continuity note entry (`SeedNote`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedNote {
    /// Optional symbolic ID for multi-folder linking and favorites.
    pub id: Option<String>,
    /// Full note body text (title derived from first non-empty line).
    pub text: String,
    /// Optional unslotted attachments on the note.
    pub attachments: Vec<SeedAttachment>,
    /// Whether this note is pinned as a favorite.
    pub favorite: bool,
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
    /// Optional symbolic ID for multi-folder linking and primary documents.
    pub id: Option<String>,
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
    /// Whether this file is pinned as a favorite.
    pub favorite: bool,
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
    /// Optional symbolic ID for multi-folder linking and favorites.
    pub id: Option<String>,
    /// Owner's initial note text.
    pub text: String,
    /// Subsequent member additions in order.
    pub additions: Vec<SeedNoteAddition>,
    /// Optional unslotted attachments on the note.
    pub attachments: Vec<SeedAttachment>,
    /// Whether this note is pinned as a favorite.
    pub favorite: bool,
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

/// Subject targeted by an explicit folder grant (group name or user contact ID).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeedFolderGrantSubject {
    /// Organization group name from `spec.groups`.
    Group(String),
    /// Individual roster contact ID from `spec.contacts`.
    User(String),
}

/// Explicit group or individual-user grant declared on a folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedFolderGrant {
    /// Target group name or individual user contact ID.
    pub subject: SeedFolderGrantSubject,
    /// Granted access level.
    pub access: SeedFolderAccess,
    /// Optional co-admin contact ID (in `spec.admins`) provisioning this grant.
    pub granted_by: Option<String>,
}

impl SeedFolderGrant {
    /// Constructs a group folder grant provisioned by the organization owner.
    #[must_use]
    pub fn group(name: impl Into<String>, access: SeedFolderAccess) -> Self {
        Self {
            subject: SeedFolderGrantSubject::Group(name.into()),
            access,
            granted_by: None,
        }
    }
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
    /// Relative exception dates excluded from a repeating series.
    pub exdates: Vec<SeedCalendarDateSpec>,
    /// Relative end date for a repeating series.
    pub repeat_until: Option<SeedCalendarDateSpec>,
    /// Raw `OrderedJson` event object preserved for bit-exact `continuitySeedTag`.
    pub raw_json: OrderedJson,
}

/// Collaborative calendar events added by a group member (`SeedCalendarAddition`).
#[derive(Debug, Clone, PartialEq)]
pub struct SeedCalendarAddition {
    /// Author's Continuity contact ID.
    pub author: String,
    /// Events appended under the member's account.
    pub events: Vec<SeedCalendarEvent>,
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
    /// Optional member additions in order.
    pub additions: Vec<SeedCalendarAddition>,
}

/// Declarative folder under the account root or a parent folder (`SeedFolder`).
#[derive(Debug, Clone, PartialEq)]
pub struct SeedFolder {
    /// Plain folder name (trimmed, non-empty, no `'/'`).
    pub name: String,
    /// Optional Tearleads theme icon ID (`theme:<icon-name>`).
    pub icon: Option<String>,
    /// Whether this folder is pinned as a favorite.
    pub favorite: bool,
    /// Explicit group grants.
    pub grants: Vec<SeedFolderGrant>,
    /// Folder notes.
    pub notes: Vec<SeedFolderNote>,
    /// Folder files.
    pub files: Vec<SeedFolderFile>,
    /// Folder calendars.
    pub calendars: Vec<SeedCalendar>,
    /// Symbolic IDs of documents/contacts linked into this folder.
    pub linked_documents: Vec<String>,
    /// Symbolic ID of the folder's primary document (`ContactContainerView`, etc.).
    pub primary_document: Option<String>,
    /// Nested child folders inheriting ancestor grants.
    pub folders: Vec<Self>,
}

/// Soft-deleted documents placed in the organization's Trash system container.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SeedTrash {
    /// Trashed notes.
    pub notes: Vec<SeedNote>,
    /// Trashed files.
    pub files: Vec<SeedFile>,
}

/// A folder shared inbound by an external peer organization.
#[derive(Debug, Clone, PartialEq)]
pub struct SeedExternalShareFolder {
    /// Folder display name.
    pub name: String,
    /// Optional theme icon ID.
    pub icon: Option<String>,
    /// Access level granted to the owner (`read` or `write`).
    pub access: SeedFolderAccess,
    /// Notes created inside the peer folder.
    pub notes: Vec<SeedNote>,
    /// Files created inside the peer folder.
    pub files: Vec<SeedFile>,
    /// Calendars created inside the peer folder.
    pub calendars: Vec<SeedCalendar>,
}

/// An external peer organization sharing folders inbound with the owner.
#[derive(Debug, Clone, PartialEq)]
pub struct SeedExternalShare {
    /// Contact ID of the peer who owns this organization.
    pub owner: String,
    /// Display name written to the peer's `organization_profile`.
    pub organization_name: String,
    /// Shared folders created under the peer's root.
    pub folders: Vec<SeedExternalShareFolder>,
}

/// Top-level Continuity schema-v10 seed specification (`SeedSpec`).
#[derive(Clone, PartialEq)]
pub struct SeedSpec {
    /// Must be `10`.
    pub schema_version: u32,
    /// Identity BIP-39 seed phrase for the seeded account (zeroized on drop).
    pub identity_seed_phrase: Zeroizing<String>,
    /// Optional display name written to the owner's `organization_profile`.
    pub organization_name: Option<String>,
    /// Optional owner self-contact seeded into Contacts as `isSelf: "1"`.
    pub owner: Option<SeedContact>,
    /// Top-level contacts seeded into the Contacts system container.
    pub contacts: Vec<SeedContact>,
    /// Top-level notes seeded into the personal root.
    pub notes: Vec<SeedNote>,
    /// Top-level non-note files seeded into the personal root.
    pub files: Vec<SeedFile>,
    /// Organization groups provisioned when `--roster` is requested.
    pub groups: Vec<SeedGroup>,
    /// Contact IDs promoted to organization co-admins alongside the owner (`--roster`).
    pub admins: Vec<String>,
    /// Top-level folders created under the personal root.
    pub folders: Vec<SeedFolder>,
    /// Optional soft-deleted items placed in Trash.
    pub trash: Option<SeedTrash>,
    /// Optional external peer organizations sharing folders inbound with the owner.
    pub external_shares: Vec<SeedExternalShare>,
}

impl std::fmt::Debug for SeedSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedSpec")
            .field("schema_version", &self.schema_version)
            .field("identity_seed_phrase", &"<redacted>")
            .field("organization_name", &self.organization_name)
            .field("owner", &self.owner)
            .field("contacts", &self.contacts)
            .field("notes", &self.notes)
            .field("files", &self.files)
            .field("groups", &self.groups)
            .field("admins", &self.admins)
            .field("folders", &self.folders)
            .field("trash", &self.trash)
            .field("external_shares", &self.external_shares)
            .finish()
    }
}
