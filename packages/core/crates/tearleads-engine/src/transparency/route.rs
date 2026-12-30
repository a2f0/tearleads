//! Closed route classifier for all 35 Gate 3 transparency-wired API endpoints
//! and URL builders for overflow inclusion and bridge consistency proof queries.

use tearleads_client::ports::HttpMethod;

/// Every API endpoint that accepts `X-Tearleads-Known-Checkpoints` and serves
/// a unified Gate 3 `transparencyProof` envelope.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransparencyRouteKind {
    /// `GET /auth/device-state/keys`
    AuthDeviceStateKeys,
    /// `PUT /auth/device-state`
    AuthDeviceStateCommit,
    /// `GET /auth/device-states/{userId}`
    AuthDeviceStateChain,
    /// `POST /auth/register`
    AuthRegister,
    /// `GET /auth/user-identity/{userId}`
    AuthUserIdentity,
    /// `POST /blobs/{blobId}/attachment-bindings`
    BlobAttachmentBind,
    /// `POST /blobs/{blobId}/attachment-bindings/{bindingId}/detach`
    BlobAttachmentDetach,
    /// `POST /containers/with-metadata-document`
    ContainerCreateWithMetadata,
    /// `POST /containers/writer-projections/query`
    ContainerWriterProjectionsQuery,
    /// `POST /containers/{containerId}/delete`
    ContainerDelete,
    /// `GET /containers/{containerId}/kek-log`
    ContainerKekLog,
    /// `POST /containers/{containerId}/{move,recite,rekey,revoke,share}`
    ContainerMutation,
    /// `POST /documents/pulls/query`
    DocumentPullsQuery,
    /// `POST /documents/writer-projections/query`
    DocumentWriterProjectionsQuery,
    /// `GET /documents/{documentId}/attachments` or `/attachments/recoverable`
    DocumentAttachmentsList,
    /// `GET /documents/{documentId}/dek-log`
    DocumentDekLog,
    /// `POST /documents/{documentId}/link` or `/unlink`
    DocumentLinkSetMutation,
    /// `GET /documents/{documentId}/purge`
    DocumentPurgeGet,
    /// `POST /documents/{documentId}/purge`
    DocumentPurgePost,
    /// `POST /documents/{documentId}/sync`
    DocumentSync,
    /// `POST /documents`
    DocumentCreate,
    /// `PUT /organizations/{organizationId}/groups/{groupId}/policy-commit`
    OrgGroupPolicyCommit,
    /// `DELETE /organizations/{organizationId}/groups/{groupId}`
    OrgGroupDelete,
    /// `POST /organizations/{organizationId}/groups`
    OrgGroupCreate,
    /// `GET /organizations/{organizationId}/policy-history`
    OrgPolicyHistory,
    /// `POST /organizations`
    OrgCreate,
    /// `GET /principals/history`
    PrincipalHistory,
    /// `GET /principals/{principalType}/{principalId}/policy/member-envelopes`
    PrincipalMemberEnvelopes,
    /// `GET /principals/{principalType}/{principalId}/policy`
    PrincipalPolicy,
}

impl TransparencyRouteKind {
    /// Operation tag recorded in durable `security_incidents` rows.
    #[must_use]
    pub const fn operation_tag(self) -> &'static str {
        match self {
            Self::AuthDeviceStateKeys
            | Self::AuthDeviceStateCommit
            | Self::AuthDeviceStateChain => "sync.device_state",
            Self::AuthRegister => "auth.register",
            Self::AuthUserIdentity => "sync.user_identity",
            Self::BlobAttachmentBind
            | Self::BlobAttachmentDetach
            | Self::DocumentAttachmentsList => "sync.attachments",
            Self::ContainerCreateWithMetadata
            | Self::ContainerWriterProjectionsQuery
            | Self::ContainerDelete
            | Self::ContainerKekLog
            | Self::ContainerMutation => "sync.containers",
            Self::DocumentPullsQuery
            | Self::DocumentWriterProjectionsQuery
            | Self::DocumentDekLog
            | Self::DocumentLinkSetMutation
            | Self::DocumentPurgeGet
            | Self::DocumentPurgePost
            | Self::DocumentSync
            | Self::DocumentCreate => "sync.documents",
            Self::OrgGroupPolicyCommit
            | Self::OrgGroupDelete
            | Self::OrgGroupCreate
            | Self::OrgPolicyHistory
            | Self::OrgCreate
            | Self::PrincipalHistory
            | Self::PrincipalMemberEnvelopes
            | Self::PrincipalPolicy => "sync.policy",
        }
    }
}

/// Strips scheme/origin (if present) and query string, returning the canonical
/// `/...` pathname.
#[must_use]
pub(crate) fn extract_pathname(url_or_path: &str) -> &str {
    let without_query = url_or_path.split('?').next().unwrap_or(url_or_path);
    if let Some((_, rest)) = without_query.split_once("://") {
        rest.find('/').map_or("/", |idx| &rest[idx..])
    } else {
        without_query
    }
}

/// Extracts path segment at zero-based index `idx` (skipping leading `/`).
#[must_use]
pub(super) fn path_segment(url_or_path: &str, idx: usize) -> Option<&str> {
    extract_pathname(url_or_path)
        .trim_start_matches('/')
        .split('/')
        .nth(idx)
        .filter(|seg| !seg.is_empty())
}

/// Classifies `(method, url_or_path)` into one of the 35 transparency-wired
/// endpoints, or returns `None` for non-transparency endpoints (including
/// `/transparency/*` proof-query routes themselves).
#[inline(never)]
#[must_use]
pub fn classify_transparency_route(
    method: HttpMethod,
    url_or_path: &str,
) -> Option<TransparencyRouteKind> {
    let path = extract_pathname(url_or_path).trim_start_matches('/');
    let mut parts = path.split('/').filter(|s| !s.is_empty());
    let s0 = parts.next()?;
    let s1 = parts.next();
    let s2 = parts.next();
    let s3 = parts.next();
    let s4 = parts.next();
    if parts.next().is_some() {
        return None;
    }

    let segs = (method, s0, s1, s2, s3, s4);
    classify_auth_blob_container_route(segs).or_else(|| classify_doc_org_principal_route(segs))
}

type RouteSegments<'a> = (
    HttpMethod,
    &'a str,
    Option<&'a str>,
    Option<&'a str>,
    Option<&'a str>,
    Option<&'a str>,
);

fn classify_auth_blob_container_route(segs: RouteSegments<'_>) -> Option<TransparencyRouteKind> {
    match segs {
        (HttpMethod::Get, "auth", Some("device-state"), Some("keys"), None, None) => {
            Some(TransparencyRouteKind::AuthDeviceStateKeys)
        }
        (HttpMethod::Put, "auth", Some("device-state"), None, None, None) => {
            Some(TransparencyRouteKind::AuthDeviceStateCommit)
        }
        (HttpMethod::Get, "auth", Some("device-states"), Some(_), None, None) => {
            Some(TransparencyRouteKind::AuthDeviceStateChain)
        }
        (HttpMethod::Post, "auth", Some("register"), None, None, None) => {
            Some(TransparencyRouteKind::AuthRegister)
        }
        (HttpMethod::Get, "auth", Some("user-identity"), Some(_), None, None) => {
            Some(TransparencyRouteKind::AuthUserIdentity)
        }
        (HttpMethod::Post, "blobs", Some(_), Some("attachment-bindings"), None, None) => {
            Some(TransparencyRouteKind::BlobAttachmentBind)
        }
        (
            HttpMethod::Post,
            "blobs",
            Some(_),
            Some("attachment-bindings"),
            Some(_),
            Some("detach"),
        ) => Some(TransparencyRouteKind::BlobAttachmentDetach),
        (HttpMethod::Post, "containers", Some("with-metadata-document"), None, None, None) => {
            Some(TransparencyRouteKind::ContainerCreateWithMetadata)
        }
        (HttpMethod::Post, "containers", Some("writer-projections"), Some("query"), None, None) => {
            Some(TransparencyRouteKind::ContainerWriterProjectionsQuery)
        }
        (HttpMethod::Post, "containers", Some(_), Some("delete"), None, None) => {
            Some(TransparencyRouteKind::ContainerDelete)
        }
        (HttpMethod::Get, "containers", Some(_), Some("kek-log"), None, None) => {
            Some(TransparencyRouteKind::ContainerKekLog)
        }
        (
            HttpMethod::Post,
            "containers",
            Some(_),
            Some("move" | "recite" | "rekey" | "revoke" | "share"),
            None,
            None,
        ) => Some(TransparencyRouteKind::ContainerMutation),
        _ => None,
    }
}

fn classify_doc_org_principal_route(segs: RouteSegments<'_>) -> Option<TransparencyRouteKind> {
    match segs {
        (HttpMethod::Post, "documents", None, None, None, None) => {
            Some(TransparencyRouteKind::DocumentCreate)
        }
        (HttpMethod::Post, "documents", Some("pulls"), Some("query"), None, None) => {
            Some(TransparencyRouteKind::DocumentPullsQuery)
        }
        (HttpMethod::Post, "documents", Some("writer-projections"), Some("query"), None, None) => {
            Some(TransparencyRouteKind::DocumentWriterProjectionsQuery)
        }
        (
            HttpMethod::Get,
            "documents",
            Some(_),
            Some("attachments"),
            None | Some("recoverable"),
            None,
        ) => Some(TransparencyRouteKind::DocumentAttachmentsList),
        (HttpMethod::Get, "documents", Some(_), Some("dek-log"), None, None) => {
            Some(TransparencyRouteKind::DocumentDekLog)
        }
        (HttpMethod::Post, "documents", Some(_), Some("link" | "unlink"), None, None) => {
            Some(TransparencyRouteKind::DocumentLinkSetMutation)
        }
        (HttpMethod::Get, "documents", Some(_), Some("purge"), None, None) => {
            Some(TransparencyRouteKind::DocumentPurgeGet)
        }
        (HttpMethod::Post, "documents", Some(_), Some("purge"), None, None) => {
            Some(TransparencyRouteKind::DocumentPurgePost)
        }
        (HttpMethod::Post, "documents", Some(_), Some("sync"), None, None) => {
            Some(TransparencyRouteKind::DocumentSync)
        }
        (HttpMethod::Post, "organizations", None, None, None, None) => {
            Some(TransparencyRouteKind::OrgCreate)
        }
        (HttpMethod::Post, "organizations", Some(_), Some("groups"), None, None) => {
            Some(TransparencyRouteKind::OrgGroupCreate)
        }
        (HttpMethod::Delete, "organizations", Some(_), Some("groups"), Some(_), None) => {
            Some(TransparencyRouteKind::OrgGroupDelete)
        }
        (
            HttpMethod::Put,
            "organizations",
            Some(_),
            Some("groups"),
            Some(_),
            Some("policy-commit"),
        ) => Some(TransparencyRouteKind::OrgGroupPolicyCommit),
        (HttpMethod::Get, "organizations", Some(_), Some("policy-history"), None, None) => {
            Some(TransparencyRouteKind::OrgPolicyHistory)
        }
        (HttpMethod::Get, "principals", Some("history"), None, None, None) => {
            Some(TransparencyRouteKind::PrincipalHistory)
        }
        (
            HttpMethod::Get,
            "principals",
            Some("organization" | "group"),
            Some(_),
            Some("policy"),
            None,
        ) => Some(TransparencyRouteKind::PrincipalPolicy),
        (
            HttpMethod::Get,
            "principals",
            Some("organization" | "group"),
            Some(_),
            Some("policy"),
            Some("member-envelopes"),
        ) => Some(TransparencyRouteKind::PrincipalMemberEnvelopes),
        _ => None,
    }
}

/// Percent-encodes a C2SP `logId` for path interpolation into
/// `/transparency/logs/{logId}/proofs/...`.
#[must_use]
pub(crate) fn percent_encode_log_id(log_id: &str) -> String {
    let mut out = String::with_capacity(log_id.len().saturating_add(12));
    for byte in log_id.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

/// Builds `/transparency/logs/{encodedLogId}/proofs/inclusion?treeSize=...&leafHash=...`.
#[must_use]
pub(super) fn build_inclusion_proof_path(log_id: &str, tree_size: u64, leaf_hash: &str) -> String {
    format!(
        "/transparency/logs/{}/proofs/inclusion?treeSize={tree_size}&leafHash={leaf_hash}",
        percent_encode_log_id(log_id),
    )
}

/// Builds `/transparency/logs/{encodedLogId}/proofs/consistency?first=...&second=...`.
#[must_use]
pub(super) fn build_consistency_proof_path(
    log_id: &str,
    first_tree_size: u64,
    second_tree_size: u64,
) -> String {
    format!(
        "/transparency/logs/{}/proofs/consistency?first={first_tree_size}&second={second_tree_size}",
        percent_encode_log_id(log_id),
    )
}
