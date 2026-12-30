//! Target-neutral mountable Virtual Filesystem (VFS) projection and sync-ready
//! in-place note editing over `StoragePort` + `BlobStorePort` + `RngPort`.
//!
//! Shared across `tearleads-native` (`EngineVfsService`), `tearleads-host`,
//! `tearleads-cli fs`, and future FUSE / macOS `FileProvider` / `FSKit` mount
//! daemons. The engine file that the app downloads has no `EngineVfsService`.

mod error;
mod render;
mod write;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_client::repos::containers::{
    ContainerRecord, list_all_containers, list_child_containers,
};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, list_document_projections_in_container,
};
use tearleads_core::hash::sha256_bytes;

use crate::blobs::BlobStorePort;

pub use self::error::VfsError;
use self::render::{
    assign_unique_names, attr_for_node, container_display_base, document_file_base,
    list_attachment_entries, list_live_attachment_projections, render_document_bytes,
};
pub use self::write::{
    VfsNoteWriteInput, VfsWriteOutcome, validate_single_name, vfs_update_note,
    vfs_update_note_with_peer_resolver,
};

/// POSIX file type for a VFS node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VfsEntryKind {
    /// Directory (root `/`, container folder, or `<doc>.attachments`).
    Directory,
    /// Regular file (projected document or decrypted attachment blob).
    File,
}

/// POSIX-style metadata attributes for one VFS node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VfsAttr {
    /// Deterministic non-zero 64-bit inode (`1` reserved for `/`).
    pub inode: u64,
    /// Directory or regular file.
    pub kind: VfsEntryKind,
    /// Byte length (`0` for directories).
    pub size: u64,
    /// POSIX permission bits (`0o040_700` dir, `0o100_600` rw file, `0o100_400` ro file).
    pub mode: u32,
    /// Whether the underlying container/document grants write access.
    pub writable: bool,
    /// ISO-8601 modification timestamp.
    pub updated_at: String,
    /// Canonical Tearleads entity identifier (`root`, container ID, local doc ID, or `local_id:slot_id`).
    pub entity_id: String,
}

/// One named directory entry returned by [`vfs_readdir`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VfsDirEntry {
    /// Safe filename component (never containing `/`, `\`, NUL, `.`, or `..`).
    pub name: String,
    /// Node metadata attributes.
    pub attr: VfsAttr,
}

/// Reserved inode for the VFS root `/`.
pub const VFS_ROOT_INODE: u64 = 1;

/// Parses and validates an absolute VFS path (e.g. `"/"` or `"/Work/notes.md"`).
///
/// Rejects relative paths, NUL bytes, backslashes, empty interior segments,
/// and `.` / `..` path-traversal components.
///
/// # Errors
/// Returns [`VfsError::Invalid`] on invalid or traversal paths.
pub fn parse_vfs_path(path: &str) -> Result<Vec<&str>, VfsError> {
    if !path.starts_with('/') {
        return Err(VfsError::Invalid(format!(
            "VFS path must be absolute (start with '/'): '{path}'"
        )));
    }
    if path.as_bytes().contains(&0) || path.contains('\\') {
        return Err(VfsError::Invalid(
            "VFS path contains forbidden control or backslash characters".to_owned(),
        ));
    }
    if path == "/" {
        return Ok(Vec::new());
    }
    let trimmed = path.strip_prefix('/').unwrap_or(path);
    let trimmed = trimmed.strip_suffix('/').unwrap_or(trimmed);
    if trimmed.is_empty() {
        return Err(VfsError::Invalid(
            "VFS path contains empty segment".to_owned(),
        ));
    }
    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(VfsError::Invalid(format!(
                "VFS path contains forbidden segment '{seg}'"
            )));
        }
        segments.push(seg);
    }
    Ok(segments)
}

/// Maximum UTF-8 byte length for a sanitized stem so appended extensions
/// (`.md`, `.attachments`) and disambiguation suffixes stay under `NAME_MAX` (255).
const MAX_SANITIZED_NAME_BYTES: usize = 200;

fn sanitize_component_raw(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(MAX_SANITIZED_NAME_BYTES));
    for ch in raw.trim().chars() {
        let mapped = if ch == '/' || ch == '\\' || ch == '\0' || ch.is_control() {
            '_'
        } else {
            ch
        };
        if out.len() + mapped.len_utf8() > MAX_SANITIZED_NAME_BYTES {
            break;
        }
        out.push(mapped);
    }
    let cleaned = out.trim();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        String::new()
    } else {
        cleaned.to_owned()
    }
}

/// Sanitizes an arbitrary container name, document title, or attachment name into
/// a safe single path component bounded below POSIX `NAME_MAX`.
///
/// Guarantees the returned string is NEVER empty, `.`, or `..`, and NEVER
/// contains `/`, `\`, NUL, or control characters — even if `fallback` itself
/// is untrusted.
#[must_use]
pub fn sanitize_vfs_name(raw: &str, fallback: &str) -> String {
    let primary = sanitize_component_raw(raw);
    if !primary.is_empty() {
        return primary;
    }
    let fb = sanitize_component_raw(fallback);
    if !fb.is_empty() {
        return fb;
    }
    "item".to_owned()
}

/// Derives a deterministic non-zero inode (`>= 2`) for `(tag, entity_id)`.
#[must_use]
pub fn derive_vfs_inode(tag: &str, entity_id: &str) -> u64 {
    let digest = sha256_bytes(format!("tearleads.vfs.inode.v1:{tag}:{entity_id}").as_bytes());
    let mut first8 = [0_u8; 8];
    first8.copy_from_slice(digest.get(..8).unwrap_or(&[0_u8; 8]));
    let raw = u64::from_be_bytes(first8);
    if raw < 2 { raw.saturating_add(2) } else { raw }
}

pub(super) fn is_writable_access(level: &str) -> bool {
    level.eq_ignore_ascii_case("write") || level.eq_ignore_ascii_case("admin")
}

pub(super) fn document_file_extension(kind: &str) -> &'static str {
    match kind {
        "note" => "md",
        "env" | "env_file" => "env",
        _ => "json",
    }
}

#[derive(Debug, Clone)]
pub(super) enum ResolvedNode {
    Root,
    Container(ContainerRecord),
    Document {
        parent_writable: bool,
        doc: DocumentProjectionRecord,
    },
    AttachmentDir {
        doc: DocumentProjectionRecord,
    },
    AttachmentFile {
        doc: DocumentProjectionRecord,
        proj: AttachmentBlobProjectionRecord,
    },
}

/// Unified namespace item inside a container directory so child folders,
/// documents, and `<doc>.attachments` directories never shadow or duplicate.
#[derive(Debug, Clone)]
pub(super) enum ContainerChild {
    Subdir(ContainerRecord),
    Document {
        parent_writable: bool,
        doc: DocumentProjectionRecord,
    },
    AttachmentDir {
        doc: DocumentProjectionRecord,
        base_name: String,
    },
}

impl ContainerChild {
    fn base_name(&self) -> String {
        match self {
            Self::Subdir(c) => container_display_base(c),
            Self::Document { doc, .. } => document_file_base(doc),
            Self::AttachmentDir { base_name, .. } => base_name.clone(),
        }
    }

    fn entity_id(&self) -> &str {
        match self {
            Self::Subdir(c) => c.id.as_str(),
            Self::Document { doc, .. } | Self::AttachmentDir { doc, .. } => doc.local_id.as_str(),
        }
    }

    fn into_resolved_node(self) -> ResolvedNode {
        match self {
            Self::Subdir(c) => ResolvedNode::Container(c),
            Self::Document {
                parent_writable,
                doc,
            } => ResolvedNode::Document {
                parent_writable,
                doc,
            },
            Self::AttachmentDir { doc, .. } => ResolvedNode::AttachmentDir { doc },
        }
    }
}

/// Lists all direct children of `container` with unified collision-free names.
pub(super) fn list_container_children<S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &ContainerRecord,
) -> Result<Vec<(String, ContainerChild)>, VfsError> {
    let mut items = Vec::new();
    for child in list_child_containers(storage, &container.id)? {
        items.push(ContainerChild::Subdir(child));
    }
    let docs = assign_unique_names(
        list_document_projections_in_container(storage, &container.id)?,
        document_file_base,
        |d| d.local_id.as_str(),
    );
    let writable = is_writable_access(&container.effective_access_level);
    for (doc_name, doc) in docs {
        let has_live_att = !list_live_attachment_projections(storage, &doc.local_id)?.is_empty();
        items.push(ContainerChild::Document {
            parent_writable: writable,
            doc: doc.clone(),
        });
        if has_live_att {
            items.push(ContainerChild::AttachmentDir {
                doc,
                base_name: format!("{doc_name}.attachments"),
            });
        }
    }
    Ok(assign_unique_names(
        items,
        ContainerChild::base_name,
        ContainerChild::entity_id,
    ))
}

fn root_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<(String, ContainerRecord)>, VfsError> {
    let roots: Vec<ContainerRecord> = list_all_containers(storage)?
        .into_iter()
        .filter(|c| c.parent_id.is_none())
        .collect();
    Ok(assign_unique_names(roots, container_display_base, |c| {
        c.id.as_str()
    }))
}

fn resolve_node<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &str,
) -> Result<ResolvedNode, VfsError> {
    let segments = parse_vfs_path(path)?;
    if segments.is_empty() {
        return Ok(ResolvedNode::Root);
    }
    let mut current = ResolvedNode::Root;
    for seg in segments {
        current = step_child(storage, &current, seg)?;
    }
    Ok(current)
}

fn step_child<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent: &ResolvedNode,
    seg: &str,
) -> Result<ResolvedNode, VfsError> {
    match parent {
        ResolvedNode::Root => {
            for (name, container) in root_containers(storage)? {
                if name == seg {
                    return Ok(ResolvedNode::Container(container));
                }
            }
            Err(VfsError::NotFound(format!("not found: '/{seg}'")))
        }
        ResolvedNode::Container(container) => {
            for (name, child) in list_container_children(storage, container)? {
                if name == seg {
                    return Ok(child.into_resolved_node());
                }
            }
            Err(VfsError::NotFound(format!(
                "entry '{seg}' not found in container '{}'",
                container.id
            )))
        }
        ResolvedNode::AttachmentDir { doc } => {
            for (name, proj) in list_attachment_entries(storage, doc)? {
                if name == seg {
                    return Ok(ResolvedNode::AttachmentFile {
                        doc: doc.clone(),
                        proj,
                    });
                }
            }
            Err(VfsError::NotFound(format!("attachment not found: '{seg}'")))
        }
        ResolvedNode::Document { .. } | ResolvedNode::AttachmentFile { .. } => Err(
            VfsError::NotDirectory(format!("cannot traverse through file to '{seg}'")),
        ),
    }
}

pub(super) fn resolve_container_by_path<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &str,
) -> Result<ContainerRecord, VfsError> {
    match resolve_node(storage, path)? {
        ResolvedNode::Container(c) => Ok(c),
        ResolvedNode::Root => Err(VfsError::Invalid(
            "root '/' cannot hold files directly; select an organization container".to_owned(),
        )),
        ResolvedNode::Document { .. }
        | ResolvedNode::AttachmentDir { .. }
        | ResolvedNode::AttachmentFile { .. } => Err(VfsError::Invalid(format!(
            "'{path}' is not a writable container directory"
        ))),
    }
}

/// Returns POSIX-style metadata attributes for `path`.
///
/// # Errors
/// Returns [`VfsError`] if `path` is invalid or does not exist.
pub fn vfs_stat<S: StoragePort + ?Sized>(storage: &mut S, path: &str) -> Result<VfsAttr, VfsError> {
    let node = resolve_node(storage, path)?;
    attr_for_node(storage, &node)
}

/// Lists sorted entries inside directory `path`.
///
/// # Errors
/// Returns [`VfsError`] if `path` is invalid, absent, or not a directory.
pub fn vfs_readdir<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &str,
) -> Result<Vec<VfsDirEntry>, VfsError> {
    let node = resolve_node(storage, path)?;
    let mut entries = Vec::new();
    match node {
        ResolvedNode::Root => {
            for (name, c) in root_containers(storage)? {
                let attr = attr_for_node(storage, &ResolvedNode::Container(c))?;
                entries.push(VfsDirEntry { name, attr });
            }
        }
        ResolvedNode::Container(container) => {
            for (name, child) in list_container_children(storage, &container)? {
                let attr = attr_for_node(storage, &child.into_resolved_node())?;
                entries.push(VfsDirEntry { name, attr });
            }
        }
        ResolvedNode::AttachmentDir { doc } => {
            for (name, proj) in list_attachment_entries(storage, &doc)? {
                let attr = attr_for_node(
                    storage,
                    &ResolvedNode::AttachmentFile {
                        doc: doc.clone(),
                        proj,
                    },
                )?;
                entries.push(VfsDirEntry { name, attr });
            }
        }
        ResolvedNode::Document { .. } | ResolvedNode::AttachmentFile { .. } => {
            return Err(VfsError::NotDirectory(format!(
                "'{path}' is not a directory"
            )));
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut entries, |a, b| a.name.cmp(&b.name));
    Ok(entries)
}

/// Reads the full projected or decrypted attachment bytes of file `path`.
///
/// Terminally purged documents (`DocumentSyncFailure::RemotelyPurged`) remain
/// intentionally readable here so users can inspect or export preserved local
/// edits from Recovery while [`vfs_update_note`] refuses further writes.
///
/// # Errors
/// Returns [`VfsError`] if `path` is not a file or an attachment blob is
/// not hydrated locally, or [`VfsError::Blob`] on decryption/integrity failure.
pub fn vfs_read_file<S: StoragePort + ?Sized, B: BlobStorePort + ?Sized>(
    storage: &mut S,
    blobs: &mut B,
    path: &str,
) -> Result<Vec<u8>, VfsError> {
    vfs_read_file_bounded(storage, blobs, path, usize::MAX)
}

/// Reads the projected or decrypted attachment bytes of file `path`, enforcing
/// `max_bytes` against projected attachment `byte_length` before decrypting
/// and against the rendered/decrypted output length before returning.
///
/// # Errors
/// Returns [`VfsError::TooLarge`] when the projected attachment size or final
/// byte length exceeds `max_bytes`, or any [`VfsError`] from [`vfs_read_file`].
pub fn vfs_read_file_bounded<S: StoragePort + ?Sized, B: BlobStorePort + ?Sized>(
    storage: &mut S,
    blobs: &mut B,
    path: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, VfsError> {
    let mut data = match resolve_node(storage, path)? {
        ResolvedNode::Document { doc, .. } => render_document_bytes(storage, &doc)?,
        ResolvedNode::AttachmentFile { proj, .. } => {
            let projected_len = u64::try_from(proj.byte_length).unwrap_or(0);
            if projected_len > u64::try_from(max_bytes).unwrap_or(u64::MAX) {
                return Err(VfsError::TooLarge(format!(
                    "VFS attachment '{path}' ({projected_len} bytes) exceeds {max_bytes}-byte limit"
                )));
            }
            blobs.read_blob(&proj.storage_key)?.ok_or_else(|| {
                VfsError::NotFound(format!(
                    "attachment blob '{}' is not hydrated locally",
                    proj.storage_key
                ))
            })?
        }
        ResolvedNode::Root | ResolvedNode::Container(_) | ResolvedNode::AttachmentDir { .. } => {
            return Err(VfsError::IsDirectory(format!("'{path}' is a directory")));
        }
    };
    if data.len() > max_bytes {
        let len = data.len();
        zeroize::Zeroize::zeroize(&mut data);
        return Err(VfsError::TooLarge(format!(
            "VFS file '{path}' ({len} bytes) exceeds {max_bytes}-byte limit"
        )));
    }
    Ok(data)
}
