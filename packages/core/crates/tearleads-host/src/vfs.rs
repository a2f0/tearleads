//! Mountable read-only Virtual Filesystem (VFS) projection over `StoragePort`
//! + `BlobStorePort` + `tearleads-engine`.
//!
//! Designed as a shared host seam consumed directly by `tearleads-cli fs`
//! commands and future FUSE / macOS `FileProvider` / `FSKit` mount daemons.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_client::repos::containers::{
    ContainerRecord, list_all_containers, list_child_containers,
};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, list_document_projections_in_container,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::blobs::BlobStorePort;

use crate::error::HostError;
use crate::vfs_render::{
    assign_unique_names, attr_for_node, container_display_base, document_file_base,
    list_attachment_entries, list_live_attachment_projections, render_document_bytes,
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
/// Returns [`HostError::Vfs`] on invalid or traversal paths.
pub fn parse_vfs_path(path: &str) -> Result<Vec<&str>, HostError> {
    if !path.starts_with('/') {
        return Err(HostError::Vfs(format!(
            "VFS path must be absolute (start with '/'): '{path}'"
        )));
    }
    if path.as_bytes().contains(&0) || path.contains('\\') {
        return Err(HostError::Vfs(
            "VFS path contains forbidden control or backslash characters".to_owned(),
        ));
    }
    if path == "/" {
        return Ok(Vec::new());
    }
    let trimmed = path.strip_prefix('/').unwrap_or(path);
    let trimmed = trimmed.strip_suffix('/').unwrap_or(trimmed);
    if trimmed.is_empty() {
        return Err(HostError::Vfs("VFS path contains empty segment".to_owned()));
    }
    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(HostError::Vfs(format!(
                "VFS path contains forbidden segment '{seg}'"
            )));
        }
        segments.push(seg);
    }
    Ok(segments)
}

/// Sanitizes an arbitrary container name, document title, or attachment name into
/// a safe single path component.
#[must_use]
pub fn sanitize_vfs_name(raw: &str, fallback: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        if ch == '/' || ch == '\\' || ch == '\0' || ch.is_control() {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let cleaned = out.trim();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        fallback.to_owned()
    } else {
        cleaned.to_owned()
    }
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

pub(crate) fn is_writable_access(level: &str) -> bool {
    !level.eq_ignore_ascii_case("read")
}

pub(crate) fn document_file_extension(kind: &str) -> &'static str {
    match kind {
        "note" => "md",
        "env" => "env",
        _ => "json",
    }
}

#[derive(Debug, Clone)]
pub(crate) enum ResolvedNode {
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

fn root_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<(String, ContainerRecord)>, HostError> {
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
) -> Result<ResolvedNode, HostError> {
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
) -> Result<ResolvedNode, HostError> {
    match parent {
        ResolvedNode::Root => {
            for (name, container) in root_containers(storage)? {
                if name == seg {
                    return Ok(ResolvedNode::Container(container));
                }
            }
            Err(HostError::Vfs(format!("not found: '/{seg}'")))
        }
        ResolvedNode::Container(container) => step_inside_container(storage, container, seg),
        ResolvedNode::AttachmentDir { doc } => {
            for (name, proj) in list_attachment_entries(storage, doc)? {
                if name == seg {
                    return Ok(ResolvedNode::AttachmentFile {
                        doc: doc.clone(),
                        proj,
                    });
                }
            }
            Err(HostError::Vfs(format!("attachment not found: '{seg}'")))
        }
        ResolvedNode::Document { .. } | ResolvedNode::AttachmentFile { .. } => Err(HostError::Vfs(
            format!("cannot traverse through file to '{seg}'"),
        )),
    }
}

fn step_inside_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &ContainerRecord,
    seg: &str,
) -> Result<ResolvedNode, HostError> {
    let subdirs = assign_unique_names(
        list_child_containers(storage, &container.id)?,
        container_display_base,
        |c| c.id.as_str(),
    );
    for (name, child) in subdirs {
        if name == seg {
            return Ok(ResolvedNode::Container(child));
        }
    }
    let docs = assign_unique_names(
        list_document_projections_in_container(storage, &container.id)?,
        document_file_base,
        |d| d.local_id.as_str(),
    );
    let writable = is_writable_access(&container.effective_access_level);
    for (name, doc) in docs {
        if name == seg {
            return Ok(ResolvedNode::Document {
                parent_writable: writable,
                doc,
            });
        }
        if format!("{name}.attachments") == seg {
            let live = list_live_attachment_projections(storage, &doc.local_id)?;
            if !live.is_empty() {
                return Ok(ResolvedNode::AttachmentDir { doc });
            }
        }
    }
    Err(HostError::Vfs(format!(
        "entry '{seg}' not found in container '{}'",
        container.id
    )))
}

pub(crate) fn resolve_container_by_path<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &str,
) -> Result<ContainerRecord, HostError> {
    match resolve_node(storage, path)? {
        ResolvedNode::Container(c) => Ok(c),
        ResolvedNode::Root => Err(HostError::Vfs(
            "root '/' cannot hold files directly; select an organization container".to_owned(),
        )),
        ResolvedNode::Document { .. }
        | ResolvedNode::AttachmentDir { .. }
        | ResolvedNode::AttachmentFile { .. } => Err(HostError::Vfs(format!(
            "'{path}' is not a writable container directory"
        ))),
    }
}

/// Returns POSIX-style metadata attributes for `path`.
///
/// # Errors
/// Returns [`HostError::Vfs`] if `path` is invalid or does not exist.
pub fn vfs_stat<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &str,
) -> Result<VfsAttr, HostError> {
    let node = resolve_node(storage, path)?;
    attr_for_node(storage, &node)
}

/// Lists sorted entries inside directory `path`.
///
/// # Errors
/// Returns [`HostError::Vfs`] if `path` is invalid, absent, or not a directory.
pub fn vfs_readdir<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &str,
) -> Result<Vec<VfsDirEntry>, HostError> {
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
            collect_container_entries(storage, &container, &mut entries)?;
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
            return Err(HostError::Vfs(format!("'{path}' is not a directory")));
        }
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(entries)
}

fn collect_container_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &ContainerRecord,
    entries: &mut Vec<VfsDirEntry>,
) -> Result<(), HostError> {
    let subdirs = assign_unique_names(
        list_child_containers(storage, &container.id)?,
        container_display_base,
        |c| c.id.as_str(),
    );
    for (name, child) in subdirs {
        let attr = attr_for_node(storage, &ResolvedNode::Container(child))?;
        entries.push(VfsDirEntry { name, attr });
    }
    let docs = assign_unique_names(
        list_document_projections_in_container(storage, &container.id)?,
        document_file_base,
        |d| d.local_id.as_str(),
    );
    let writable = is_writable_access(&container.effective_access_level);
    for (name, doc) in docs {
        let live = list_live_attachment_projections(storage, &doc.local_id)?;
        let doc_attr = attr_for_node(
            storage,
            &ResolvedNode::Document {
                parent_writable: writable,
                doc: doc.clone(),
            },
        )?;
        entries.push(VfsDirEntry {
            name: name.clone(),
            attr: doc_attr,
        });
        if !live.is_empty() {
            let att_attr = attr_for_node(storage, &ResolvedNode::AttachmentDir { doc })?;
            entries.push(VfsDirEntry {
                name: format!("{name}.attachments"),
                attr: att_attr,
            });
        }
    }
    Ok(())
}

/// Reads the full projected or decrypted attachment bytes of file `path`.
///
/// # Errors
/// Returns [`HostError::Vfs`] if `path` is not a file or an attachment blob is
/// not hydrated locally, or [`HostError::Blob`] on decryption/integrity failure.
pub fn vfs_read_file<S: StoragePort + ?Sized, B: BlobStorePort + ?Sized>(
    storage: &mut S,
    blobs: &mut B,
    path: &str,
) -> Result<Vec<u8>, HostError> {
    match resolve_node(storage, path)? {
        ResolvedNode::Document { doc, .. } => render_document_bytes(storage, &doc),
        ResolvedNode::AttachmentFile { proj, .. } => {
            blobs.read_blob(&proj.storage_key)?.ok_or_else(|| {
                HostError::Vfs(format!(
                    "attachment blob '{}' is not hydrated locally",
                    proj.storage_key
                ))
            })
        }
        ResolvedNode::Root | ResolvedNode::Container(_) | ResolvedNode::AttachmentDir { .. } => {
            Err(HostError::Vfs(format!("'{path}' is a directory")))
        }
    }
}
