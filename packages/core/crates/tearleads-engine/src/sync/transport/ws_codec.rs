//! Realtime WebSocket ticket minting/reuse (`POST /auth/ws-ticket`),
//! `/events?ticket=...` URL construction, and strict `WsClientDeclaration` /
//! `WsServerMessage` codecs matching `packages/validators/src/realtime/*`.

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort};

use crate::sync::SyncError;
use crate::sync::transport::http::{SyncHttpClient, canonical_auth_origin};

/// Ticket lifetime and half-TTL reuse window (`60s` / `30s`).
pub const WS_TICKET_TTL_MS: u64 = 60_000;
/// Maximum login `wsTicket` reuse age (`30_000` ms = half TTL).
pub const WS_TICKET_REUSE_WINDOW_MS: u64 = WS_TICKET_TTL_MS / 2;
/// Maximum serialized client WebSocket declaration frame size in bytes.
pub const MAX_WS_DECLARATION_BYTES: usize = 1_000_000;
/// Maximum `containerIds` per `known_containers*` declaration.
pub const MAX_WS_KNOWN_CONTAINERS: usize = 256;
/// Maximum `declarationId` string length.
pub const MAX_WS_DECLARATION_ID_LEN: usize = 128;
/// Maximum `organizationMembershipsRevision` string length (`wsShared.ts`).
pub const MAX_WS_MEMBERSHIPS_REVISION_LEN: usize = 128;
/// Maximum `readModelCursor` string length (`OrganizationReadModelEncodedCursorSchema`).
pub const MAX_WS_READ_MODEL_CURSOR_LEN: usize = 512;

/// Resolves a single-use `/events?ticket=...` WebSocket ticket (reuses login ticket
/// while younger than [`WS_TICKET_REUSE_WINDOW_MS`], else mints via `POST /auth/ws-ticket`).
///
/// # Errors
/// Returns [`SyncError`] if unauthenticated, HTTP fails, or `ticket` is absent.
pub fn resolve_ws_ticket<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
) -> Result<String, SyncError> {
    let now = client.now_ms();
    if let Some(session) = client.session_mut()
        && let Some(login_ticket) = session.login_ws_ticket.take()
        && !login_ticket.ticket.is_empty()
        && now >= login_ticket.issued_at_ms
        && now - login_ticket.issued_at_ms < WS_TICKET_REUSE_WINDOW_MS
    {
        return Ok(login_ticket.ticket);
    }
    let resp = client.post_json("/auth/ws-ticket", None, true)?;
    let ticket = resp
        .get("ticket")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SyncError::protocol("POST /auth/ws-ticket response missing non-empty ticket")
        })?;
    Ok(ticket.to_owned())
}

/// Builds the `/events?ticket=...` WebSocket URL (`wss://` / `ws://`), percent-encoding `ticket`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `api_origin` or `ticket` is invalid.
pub fn build_events_ws_url(api_origin: &str, ticket: &str) -> Result<String, SyncError> {
    if ticket.is_empty() || !ticket.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(SyncError::protocol(
            "WebSocket ticket is empty or contains non-graphic characters",
        ));
    }
    let canonical = canonical_auth_origin(api_origin)?;
    let ws_origin = if let Some(rest) = canonical.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = canonical.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return Err(SyncError::protocol("invalid canonical origin scheme"));
    };
    Ok(format!(
        "{ws_origin}/events?ticket={}",
        percent_encode_query_value(ticket)
    ))
}

pub(crate) use crate::admin::wire::encode_query_component as percent_encode_query_value;

/// Client-to-server WebSocket subscription declaration (`WsClientDeclaration`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsClientDeclaration {
    /// Replaces the socket's declared container interest set (`known_containers`).
    KnownContainers {
        /// Container UUIDs (at most `256`).
        container_ids: Vec<String>,
        /// Optional barrier correlation ID echoed in `known_containers_ack`.
        declaration_id: Option<String>,
        /// Optional held membership-list revision echoed by `known_containers_ack`
        /// so an unchanged reconnect skips `GET /organization-memberships`.
        organization_memberships_revision: Option<String>,
    },
    /// Incrementally adds container IDs (`known_containers.add`).
    KnownContainersAdd {
        /// Container UUIDs to add (at most `256`).
        container_ids: Vec<String>,
        /// Optional correlation ID.
        declaration_id: Option<String>,
    },
    /// Incrementally removes container IDs (`known_containers.remove`).
    KnownContainersRemove {
        /// Container UUIDs to remove (at most `256`).
        container_ids: Vec<String>,
        /// Optional correlation ID.
        declaration_id: Option<String>,
    },
    /// Declares active organization read-model interest (`known_organizations`, max 1 org).
    KnownOrganizations {
        /// Required barrier correlation ID echoed in `known_organizations_ack`.
        declaration_id: String,
        /// At most 1 organization ID.
        organization_ids: Vec<String>,
        /// Optional held read-model cursor echoed by `known_organizations_ack`
        /// so an unchanged connect/reconnect skips `GET /organizations/:id/read-model`.
        read_model_cursor: Option<String>,
    },
}

impl WsClientDeclaration {
    /// Serializes this declaration to UTF-8 JSON while enforcing wire limits
    /// (`<= 256` containers, `<= 1` organization, `<= 128`-char declarationId,
    /// `<= 1_000_000` bytes).
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if any wire bound is violated.
    pub fn to_json_text(&self) -> Result<String, SyncError> {
        let value = match self {
            Self::KnownContainers {
                container_ids,
                declaration_id,
                organization_memberships_revision,
            } => build_container_decl(
                "known_containers",
                container_ids,
                declaration_id.as_deref(),
                organization_memberships_revision.as_deref(),
            )?,
            Self::KnownContainersAdd {
                container_ids,
                declaration_id,
            } => build_container_decl(
                "known_containers.add",
                container_ids,
                declaration_id.as_deref(),
                None,
            )?,
            Self::KnownContainersRemove {
                container_ids,
                declaration_id,
            } => build_container_decl(
                "known_containers.remove",
                container_ids,
                declaration_id.as_deref(),
                None,
            )?,
            Self::KnownOrganizations {
                declaration_id,
                organization_ids,
                read_model_cursor,
            } => build_org_decl(
                declaration_id,
                organization_ids,
                read_model_cursor.as_deref(),
            )?,
        };
        let encoded = serde_json::to_string(&value)
            .map_err(|err| SyncError::Protocol(format!("failed to serialize WS frame: {err}")))?;
        if encoded.len() > MAX_WS_DECLARATION_BYTES {
            return Err(SyncError::protocol(
                "WebSocket declaration exceeds 1,000,000-byte wire limit",
            ));
        }
        Ok(encoded)
    }
}

fn build_org_decl(
    declaration_id: &str,
    organization_ids: &[String],
    read_model_cursor: Option<&str>,
) -> Result<Value, SyncError> {
    validate_declaration_id(declaration_id)?;
    if organization_ids.len() > 1 {
        return Err(SyncError::protocol(
            "known_organizations accepts at most 1 organizationId",
        ));
    }
    let mut obj = Map::from_iter([
        (
            "type".to_owned(),
            Value::String("known_organizations".to_owned()),
        ),
        (
            "declarationId".to_owned(),
            Value::String(declaration_id.to_owned()),
        ),
        (
            "organizationIds".to_owned(),
            Value::Array(
                organization_ids
                    .iter()
                    .cloned()
                    .map(Value::String)
                    .collect(),
            ),
        ),
    ]);
    if let Some(c) =
        read_model_cursor.filter(|s| !s.is_empty() && s.len() <= MAX_WS_READ_MODEL_CURSOR_LEN)
    {
        obj.insert("readModelCursor".to_owned(), Value::String(c.to_owned()));
    }
    Ok(Value::Object(obj))
}

fn validate_declaration_id(id: &str) -> Result<(), SyncError> {
    if id.is_empty() || id.len() > MAX_WS_DECLARATION_ID_LEN {
        return Err(SyncError::protocol(
            "WebSocket declarationId must be 1..=128 bytes",
        ));
    }
    Ok(())
}

fn build_container_decl(
    kind: &str,
    container_ids: &[String],
    declaration_id: Option<&str>,
    organization_memberships_revision: Option<&str>,
) -> Result<Value, SyncError> {
    if container_ids.len() > MAX_WS_KNOWN_CONTAINERS {
        return Err(SyncError::Protocol(format!(
            "{kind} exceeds {MAX_WS_KNOWN_CONTAINERS} containerIds limit"
        )));
    }
    let mut obj = Map::new();
    obj.insert("type".to_owned(), Value::String(kind.to_owned()));
    obj.insert(
        "containerIds".to_owned(),
        Value::Array(container_ids.iter().cloned().map(Value::String).collect()),
    );
    if let Some(decl_id) = declaration_id {
        validate_declaration_id(decl_id)?;
        obj.insert(
            "declarationId".to_owned(),
            Value::String(decl_id.to_owned()),
        );
    }
    if let Some(rev) = organization_memberships_revision
        && !rev.is_empty()
        && rev.len() <= MAX_WS_MEMBERSHIPS_REVISION_LEN
    {
        obj.insert(
            "organizationMembershipsRevision".to_owned(),
            Value::String(rev.to_owned()),
        );
    }
    Ok(Value::Object(obj))
}

/// Closed set of `document_mutation_created.eventType` values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentMutationHintKind {
    /// Document linked into container (`"document.link"`).
    Link,
    /// Document permanently purged (`"document.purge"`).
    Purge,
    /// Document unlinked from container (`"document.unlink"`).
    Unlink,
}

/// Server-to-client WebSocket control frame or lossy invalidation hint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsServerMessage {
    /// Ordering barrier acknowledging a `known_containers*` declaration.
    KnownContainersAck {
        /// Confirmed container IDs.
        container_ids: Vec<String>,
        /// Echoed declaration correlation ID.
        declaration_id: String,
        /// Server's current membership-list revision when the declaration named one.
        organization_memberships_revision: Option<String>,
    },
    /// Ordering barrier acknowledging a `known_organizations` declaration.
    KnownOrganizationsAck {
        /// Echoed declaration correlation ID.
        declaration_id: String,
        /// Authorized organization ID, or `None`.
        organization_id: Option<String>,
        /// Whether read-model access was authorized.
        authorized: bool,
        /// Server's current organization read-model cursor when authorized and declared.
        read_model_cursor: Option<String>,
    },
    /// Socket subscription evicted or overflowed; client must reconcile via HTTP.
    ResyncRequired {
        /// Affected container IDs.
        container_ids: Vec<String>,
    },
    /// Organization read-model cursor advanced.
    OrganizationReadModelChanged {
        /// Organization ID.
        organization_id: String,
        /// Updated cursor token.
        cursor: String,
    },
    /// Caller lost read-model access to an organization.
    OrganizationReadModelAccessRevoked {
        /// Organization ID.
        organization_id: String,
    },
    /// Lossy hint that new document update(s) were committed.
    DocumentUpdateCreated {
        /// Affected container IDs.
        container_ids: Vec<String>,
        /// Affected server document ID.
        document_id: String,
        /// Optional update UUID hints.
        update_ids: Vec<String>,
        /// True when a bound blob's bytes were verified missing and holders should repair.
        attachment_repair: bool,
    },
    /// Lossy hint that a document was linked, unlinked, or purged.
    DocumentMutationCreated {
        /// Affected container IDs.
        container_ids: Vec<String>,
        /// Affected server document ID.
        document_id: String,
        /// Mutation kind.
        event_type: DocumentMutationHintKind,
    },
    /// Lossy hint that a container was mutated/moved/shared/revoked.
    ContainerMutationCreated {
        /// Container ID.
        container_id: String,
        /// Event type string.
        event_type: String,
        /// Current parent ID, if any.
        parent_id: Option<String>,
        /// Previous parent ID on move, if any.
        previous_parent_id: Option<String>,
        /// Server timestamp.
        updated_at: String,
    },
    /// Lossy hint that direct children of one or more containers changed.
    ContainerChildrenChanged {
        /// Parent container IDs.
        container_ids: Vec<String>,
    },
    /// Lossy hint that container ancestry/keying path changed (evict writer projections).
    ContainerPathChanged {
        /// Affected container IDs.
        container_ids: Vec<String>,
    },
    /// Lossy hint that a root-lane share arrived for `user_id`.
    SharedWithYou {
        /// Recipient user ID.
        user_id: String,
    },
    /// Lossy hint that organization memberships changed for `user_id`.
    OrganizationMembershipsChanged {
        /// User ID.
        user_id: String,
    },
    /// Lossy hint that a user registered.
    UserRegistered {
        /// Registered user ID.
        user_id: String,
        /// Optional signing fingerprint.
        fingerprint: Option<String>,
    },
    /// Lossy untrusted wake-up hint that `user_id` opened a newer key epoch.
    UserKeyEpochChanged {
        /// User ID whose device chain opened a new key epoch.
        user_id: String,
        /// Unverified positive key epoch hint (never trusted without chain verification).
        key_epoch: u32,
    },
}

pub use crate::sync::transport::ws_codec_parse::parse_ws_server_message;
