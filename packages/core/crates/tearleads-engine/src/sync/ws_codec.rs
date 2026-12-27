//! Realtime WebSocket ticket minting/reuse (`POST /auth/ws-ticket`),
//! `/events?ticket=...` URL construction, and strict `WsClientDeclaration` /
//! `WsServerMessage` codecs matching `packages/validators/src/realtime/*`.

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort};

use super::SyncError;
use super::http::{SyncHttpClient, canonical_auth_origin};

/// Ticket lifetime and half-TTL reuse window (`60s` / `30s`).
pub const WS_TICKET_TTL_MS: u64 = 60_000;
/// Maximum age at which a login `wsTicket` may be reused before minting a new one.
pub const WS_TICKET_REUSE_WINDOW_MS: u64 = WS_TICKET_TTL_MS / 2;
/// Wire limits for serialized client declarations (matching `wsShared.ts`).
pub const MAX_WS_DECLARATION_BYTES: usize = 1_000_000;
/// Maximum `containerIds` carried in one `known_containers*` declaration.
pub const MAX_WS_KNOWN_CONTAINERS: usize = 256;
/// Maximum `declarationId` string length.
pub const MAX_WS_DECLARATION_ID_LEN: usize = 128;
/// Maximum `organizationMembershipsRevision` string length.
pub const MAX_WS_MEMBERSHIPS_REVISION_LEN: usize = 128;

/// Resolves a single-use WebSocket ticket for `/events?ticket=...`: reuses the
/// login ticket once when it is strictly younger than [`WS_TICKET_REUSE_WINDOW_MS`],
/// otherwise calls `POST /auth/ws-ticket`.
///
/// # Errors
/// Returns [`SyncError`] if unauthenticated, HTTP fails, or the response omits `ticket`.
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

/// Builds the `/events?ticket=...` WebSocket upgrade URL (`wss://` for `https://`,
/// `ws://` for `http://`), percent-encoding the ticket query value so base64
/// characters such as `+`, `/`, and `=` survive `URLSearchParams` decoding.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `api_origin` is invalid or `ticket` is
/// empty or contains non-graphic ASCII control/whitespace bytes.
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
    let encoded_ticket = percent_encode_query_value(ticket);
    Ok(format!("{ws_origin}/events?ticket={encoded_ticket}"))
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
            } => {
                validate_declaration_id(declaration_id)?;
                if organization_ids.len() > 1 {
                    return Err(SyncError::protocol(
                        "known_organizations accepts at most 1 organizationId",
                    ));
                }
                crate::json_obj! {
                    "type": "known_organizations",
                    "declarationId": declaration_id,
                    "organizationIds": organization_ids,
                }
            }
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

/// Parses one UTF-8 server WebSocket text frame into a typed [`WsServerMessage`].
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the frame is malformed JSON or has an
/// unknown type or missing required fields.
pub fn parse_ws_server_message(text: &str) -> Result<WsServerMessage, SyncError> {
    let parsed: Value = serde_json::from_str(text)
        .map_err(|err| SyncError::Protocol(format!("invalid WS server JSON: {err}")))?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| SyncError::protocol("WS server frame must be a JSON object"))?;
    let msg_type = req_str(obj, "type")?;
    match msg_type {
        "known_containers_ack" => Ok(WsServerMessage::KnownContainersAck {
            container_ids: req_str_vec(obj, "containerIds")?,
            declaration_id: req_str(obj, "declarationId")?.to_owned(),
            organization_memberships_revision: opt_str(obj, "organizationMembershipsRevision")
                .filter(|s| s.len() <= MAX_WS_MEMBERSHIPS_REVISION_LEN),
        }),
        "known_organizations_ack" => Ok(WsServerMessage::KnownOrganizationsAck {
            declaration_id: req_str(obj, "declarationId")?.to_owned(),
            organization_id: opt_str(obj, "organizationId"),
            authorized: obj
                .get("authorized")
                .and_then(Value::as_bool)
                .ok_or_else(|| {
                    SyncError::protocol("known_organizations_ack missing bool authorized")
                })?,
        }),
        "resync_required" => Ok(WsServerMessage::ResyncRequired {
            container_ids: req_str_vec(obj, "containerIds")?,
        }),
        "organization_read_model_changed" => Ok(WsServerMessage::OrganizationReadModelChanged {
            organization_id: req_str(obj, "organizationId")?.to_owned(),
            cursor: req_str(obj, "cursor")?.to_owned(),
        }),
        "organization_read_model_access_revoked" => {
            Ok(WsServerMessage::OrganizationReadModelAccessRevoked {
                organization_id: req_str(obj, "organizationId")?.to_owned(),
            })
        }
        "document_update_created" => Ok(WsServerMessage::DocumentUpdateCreated {
            container_ids: req_str_vec(obj, "containerIds")?,
            document_id: req_str(obj, "documentId")?.to_owned(),
            update_ids: opt_str_vec(obj, "updateIds")?,
            attachment_repair: obj
                .get("attachmentRepair")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }),
        "document_mutation_created" => {
            let kind = match req_str(obj, "eventType")? {
                "document.link" => DocumentMutationHintKind::Link,
                "document.purge" => DocumentMutationHintKind::Purge,
                "document.unlink" => DocumentMutationHintKind::Unlink,
                other => {
                    return Err(SyncError::Protocol(format!(
                        "unknown document_mutation_created eventType: {other}"
                    )));
                }
            };
            Ok(WsServerMessage::DocumentMutationCreated {
                container_ids: req_str_vec(obj, "containerIds")?,
                document_id: req_str(obj, "documentId")?.to_owned(),
                event_type: kind,
            })
        }
        "container_mutation_created" => Ok(WsServerMessage::ContainerMutationCreated {
            container_id: req_str(obj, "containerId")?.to_owned(),
            event_type: req_str(obj, "eventType")?.to_owned(),
            parent_id: opt_str(obj, "parentId"),
            previous_parent_id: opt_str(obj, "previousParentId"),
            updated_at: req_str(obj, "updatedAt")?.to_owned(),
        }),
        "container_children_changed" => Ok(WsServerMessage::ContainerChildrenChanged {
            container_ids: req_str_vec(obj, "containerIds")?,
        }),
        "container_path_changed" => Ok(WsServerMessage::ContainerPathChanged {
            container_ids: req_str_vec(obj, "containerIds")?,
        }),
        "shared_with_you" => Ok(WsServerMessage::SharedWithYou {
            user_id: req_str(obj, "userId")?.to_owned(),
        }),
        "organization_memberships_changed" => Ok(WsServerMessage::OrganizationMembershipsChanged {
            user_id: req_str(obj, "userId")?.to_owned(),
        }),
        "user_registered" => Ok(WsServerMessage::UserRegistered {
            user_id: req_str(obj, "userId")?.to_owned(),
            fingerprint: opt_str(obj, "fingerprint"),
        }),
        "user_key_epoch_changed" => Ok(WsServerMessage::UserKeyEpochChanged {
            user_id: req_str(obj, "userId")?.to_owned(),
            key_epoch: obj
                .get("keyEpoch")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .filter(|&ep| ep > 0)
                .ok_or_else(|| SyncError::protocol("user_key_epoch_changed invalid keyEpoch"))?,
        }),
        other => Err(SyncError::Protocol(format!(
            "unsupported WS server message type: {other}"
        ))),
    }
}

#[inline(never)]
fn req_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a str, SyncError> {
    opt_str_ref(obj, key)
        .ok_or_else(|| SyncError::Protocol(format!("WS frame missing string field {key}")))
}

fn opt_str_ref<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

#[inline(never)]
fn opt_str(obj: &Map<String, Value>, key: &str) -> Option<String> {
    opt_str_ref(obj, key).map(str::to_owned)
}

#[inline(never)]
fn decode_str_array(arr: &[Value], key: &str) -> Result<Vec<String>, SyncError> {
    arr.iter()
        .map(|v| {
            v.as_str()
                .map(str::to_owned)
                .ok_or_else(|| SyncError::Protocol(format!("WS frame {key} item must be a string")))
        })
        .collect()
}

#[inline(never)]
fn req_str_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<String>, SyncError> {
    let arr = obj
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol(format!("WS frame missing array field {key}")))?;
    decode_str_array(arr, key)
}

#[inline(never)]
fn opt_str_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<String>, SyncError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(arr)) => decode_str_array(arr, key),
        Some(_) => Err(SyncError::Protocol(format!(
            "WS frame field {key} must be an array"
        ))),
    }
}
