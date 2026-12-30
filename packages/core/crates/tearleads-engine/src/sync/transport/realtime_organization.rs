//! Whether the server announces the changes of the organization that this device declared.
//! Until it has confirmed that, a change is announced to nobody here.

use tearleads_client::ports::{WebSocketFrame, WebSocketPort, WebSocketState};

use crate::sync::SyncError;
use crate::sync::realtime::RealtimeController;
use crate::sync::transport::realtime_interest::encode_org_decl;
use crate::sync::ws_codec::{MAX_WS_READ_MODEL_CURSOR_LEN, WsServerMessage};

/// Outcome of a matching `known_organizations_ack` frame for the currently
/// declared organization, used by the sync runtime to decide whether to skip
/// or enqueue an HTTP read-model catch-up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationAckEffect {
    /// Declared organization ID, if any.
    pub organization_id: Option<String>,
    /// Whether the gateway authorized read-model interest.
    pub authorized: bool,
    /// Server's current read-model cursor when authorized and available.
    pub read_model_cursor: Option<String>,
}

/// An organization that this device has declared on an open connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnnouncedOrganization {
    /// The organization.
    pub organization_id: String,
    /// The declaration. No two have the same ID, on whichever connection.
    pub declaration_id: String,
}

/// Whether the server announces the changes of an organization on this connection.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(in crate::sync) enum OrganizationInterest {
    /// None was declared.
    #[default]
    Undeclared,
    /// The server has not confirmed it, or announces nothing of it any more.
    Declared(AnnouncedOrganization),
    /// It announces each change from here on.
    Confirmed(AnnouncedOrganization),
}

/// What the server says of the declared organization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum OrganizationInterestEvent<'a> {
    Acknowledged {
        declaration_id: &'a str,
        authorized: bool,
    },
    Revoked {
        organization_id: &'a str,
    },
}

impl OrganizationInterest {
    pub(in crate::sync) fn declared(organization_id: Option<&str>, declaration_id: &str) -> Self {
        organization_id.map_or(Self::Undeclared, |organization_id| {
            Self::Declared(AnnouncedOrganization {
                organization_id: organization_id.to_owned(),
                declaration_id: declaration_id.to_owned(),
            })
        })
    }

    pub(in crate::sync) fn organization_id(&self) -> Option<&str> {
        match self {
            Self::Undeclared => None,
            Self::Declared(it) | Self::Confirmed(it) => Some(&it.organization_id),
        }
    }

    /// The state after `event`.
    #[must_use]
    pub(in crate::sync) fn after(self, event: OrganizationInterestEvent<'_>) -> Self {
        match (self, event) {
            (
                Self::Declared(it),
                OrganizationInterestEvent::Acknowledged {
                    declaration_id,
                    authorized: true,
                },
            ) if it.declaration_id == declaration_id => Self::Confirmed(it),
            (Self::Confirmed(it), OrganizationInterestEvent::Revoked { organization_id })
                if it.organization_id == organization_id =>
            {
                Self::Declared(it)
            }
            (state, _) => state,
        }
    }
}

impl RealtimeController {
    /// The organization whose changes the server announces on this connection, if any.
    #[must_use]
    pub const fn announced_organization(&self) -> Option<&AnnouncedOrganization> {
        match &self.organization {
            OrganizationInterest::Confirmed(it) => Some(it),
            OrganizationInterest::Undeclared | OrganizationInterest::Declared(_) => None,
        }
    }

    /// Declares active organization read-model interest (`known_organizations`),
    /// optionally carrying the local applied `read_model_cursor` so an unchanged
    /// connect/reconnect skips `GET /organizations/:id/read-model`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on invalid frame or socket send error.
    pub fn declare_organization_with_cursor<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        organization_id: Option<&str>,
        read_model_cursor: Option<&str>,
    ) -> Result<Option<String>, SyncError> {
        if ws.state() != WebSocketState::Open {
            return Ok(None);
        }
        let decl_id = self.alloc_declaration_id("org-interest");
        let bounded_cursor =
            read_model_cursor.filter(|s| !s.is_empty() && s.len() <= MAX_WS_READ_MODEL_CURSOR_LEN);
        let frame = encode_org_decl(&decl_id, organization_id, bounded_cursor)?;
        ws.send(WebSocketFrame::Text(frame))?;
        self.organization = OrganizationInterest::declared(organization_id, &decl_id);
        Ok(Some(decl_id))
    }

    /// Updates the desired organization read-model subscription and held cursor,
    /// immediately sending `known_organizations` when the socket is already open
    /// and the declared organization differs.
    ///
    /// # Errors
    /// Returns [`SyncError`] on invalid frame or socket send error.
    pub fn set_desired_organization_with_cursor<W: WebSocketPort + ?Sized>(
        &mut self,
        ws: &mut W,
        organization_id: Option<&str>,
        read_model_cursor: Option<&str>,
    ) -> Result<Option<String>, SyncError> {
        self.desired_organization_id = organization_id.map(str::to_owned);
        self.desired_organization_cursor = organization_id.and_then(|_| {
            read_model_cursor
                .filter(|s| !s.is_empty() && s.len() <= MAX_WS_READ_MODEL_CURSOR_LEN)
                .map(str::to_owned)
        });
        if ws.state() != WebSocketState::Open
            || self.organization.organization_id() == organization_id
        {
            return Ok(None);
        }
        let cursor = self.desired_organization_cursor.clone();
        self.declare_organization_with_cursor(ws, organization_id, cursor.as_deref())
    }

    /// Updates the held cursor for the currently desired organization without
    /// resending on an already-confirmed socket; used before `on_socket_open`.
    pub fn set_desired_organization_cursor(&mut self, cursor: Option<&str>) {
        self.desired_organization_cursor = self.desired_organization_id.as_ref().and_then(|_| {
            cursor
                .filter(|s| !s.is_empty() && s.len() <= MAX_WS_READ_MODEL_CURSOR_LEN)
                .map(str::to_owned)
        });
    }

    /// Currently desired organization ID, if any.
    #[must_use]
    pub fn desired_organization_id(&self) -> Option<&str> {
        self.desired_organization_id.as_deref()
    }

    /// Currently declared organization ID on the open socket, if any.
    #[must_use]
    pub fn declared_organization_id(&self) -> Option<&str> {
        self.organization.organization_id()
    }

    pub(in crate::sync) fn note_organization(
        &mut self,
        msg: &WsServerMessage,
    ) -> Option<OrganizationAckEffect> {
        match msg {
            WsServerMessage::KnownOrganizationsAck {
                declaration_id,
                organization_id,
                authorized,
                read_model_cursor,
            } => {
                let matched_org_id = match &self.organization {
                    OrganizationInterest::Declared(it)
                        if it.declaration_id == *declaration_id
                            && organization_id
                                .as_deref()
                                .is_none_or(|ack_org| ack_org == it.organization_id) =>
                    {
                        Some(it.organization_id.clone())
                    }
                    _ => None,
                };
                if matched_org_id.is_some() {
                    let event = OrganizationInterestEvent::Acknowledged {
                        declaration_id,
                        authorized: *authorized,
                    };
                    self.organization = std::mem::take(&mut self.organization).after(event);
                }
                matched_org_id.map(|declared_org_id| OrganizationAckEffect {
                    organization_id: Some(declared_org_id),
                    authorized: *authorized,
                    read_model_cursor: read_model_cursor.clone(),
                })
            }
            WsServerMessage::OrganizationReadModelAccessRevoked { organization_id } => {
                let event = OrganizationInterestEvent::Revoked { organization_id };
                self.organization = std::mem::take(&mut self.organization).after(event);
                None
            }
            _ => None,
        }
    }
}

#[cfg(test)]
#[path = "realtime_organization_tests.rs"]
mod tests;
